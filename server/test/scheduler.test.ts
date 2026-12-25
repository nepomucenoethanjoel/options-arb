import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config';
import { Orchestrator } from '../src/scheduler';

/** Orchestrator with the cycle body replaced by a fixed-duration stub. */
class TimedOrchestrator extends Orchestrator {
  starts: number[] = [];
  constructor(private readonly cycleMs: number, private readonly fail = false) {
    super(
      { pollIntervalMs: 15_000, historyRetentionDays: 3, oliveVolOverrides: {}, oliveRealtimeSpotTriggerPct: 0 } as unknown as AppConfig,
      {} as never,
      { onSpot: () => () => {} } as never,
      { prune: () => {} } as never,
    );
  }
  override async runOnce(): Promise<void> {
    this.starts.push(Date.now());
    await new Promise((r) => setTimeout(r, this.cycleMs));
    if (this.fail) throw new Error('boom');
  }
}

describe('Orchestrator cadence', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('runs back-to-back when a cycle outlasts the interval (was every 30 s under setInterval)', async () => {
    const o = new TimedOrchestrator(15_200);
    o.start();
    await vi.advanceTimersByTimeAsync(61_000);
    o.stop();
    const gaps = o.starts.slice(1).map((t, i) => t - o.starts[i]!);
    expect(gaps.length).toBeGreaterThanOrEqual(3);
    for (const g of gaps) expect(g).toBeGreaterThanOrEqual(15_200);
    for (const g of gaps) expect(g).toBeLessThan(15_210); // not ~30 s
  });

  it('keeps the interval measured from cycle start when cycles are short', async () => {
    const o = new TimedOrchestrator(4_000);
    o.start();
    await vi.advanceTimersByTimeAsync(46_000);
    o.stop();
    const gaps = o.starts.slice(1).map((t, i) => t - o.starts[i]!);
    for (const g of gaps) expect(g).toBe(15_000);
  });

  it('keeps cycling after a cycle throws, and stop() ends the chain', async () => {
    const o = new TimedOrchestrator(1_000, true);
    o.start();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(o.starts.length).toBe(3);
    o.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(o.starts.length).toBe(3);
  });
});

describe('Orchestrator — extra listed venues', () => {
  const NOW = Date.now();
  // A real listing time: 08:00 UTC a week out (other expiry times key rows with their hour, row 96).
  const d = new Date(NOW + 7 * 86_400_000);
  d.setUTCHours(8, 0, 0, 0);
  const expiryTs = d.getTime();
  const expiryDate = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  const inst = (venue: 'derive' | 'coincall', strike: number) => ({
    venue, instrumentId: `${venue}-${strike}`, underlying: 'ETH', expiryTs, expiryDate, strike, kind: 'call' as const,
  });
  const quote = (venue: 'derive' | 'coincall', strike: number, iv: number) => ({
    venue, instrumentId: `${venue}-${strike}`, ts: Date.now(), bid: 9, bidSize: 5, ask: 10, askSize: 5, mark: 9.5,
    indexPrice: 3000, iv, ivSource: 'market' as const, source: `${venue}:test`,
  });
  const health = (venue: string) => () => ({ venue, source: `${venue}:test`, status: 'ok' as const, lastSuccessTs: 1, lastError: null });

  it('matches extra venue chains onto the grid and reports their health', async () => {
    const derive = {
      getInstruments: async () => [inst('derive', 3000)],
      getTickers: async () => [quote('derive', 3000, 0.6)],
      getHealth: health('derive'),
    };
    const olive = {
      getMarketState: async () => null,
      getAmmQuote: () => ({ rejected: 'no_olive_state' }),
      getHealth: health('olive'),
      getRealtimeHealth: () => null,
      isVolLive: () => true,
      getCachedLiquidity: () => null,
      getCachedCapacity: () => null,
      onSpot: () => () => {},
    };
    const coincall = {
      venue: 'coincall' as const,
      getChain: async () => ({ instruments: [inst('coincall', 3000), inst('coincall', 3100)], quotes: [quote('coincall', 3000, 0.55)] }),
      getHealth: health('coincall'),
    };
    const o = new Orchestrator(
      { pollIntervalMs: 15_000, historyRetentionDays: 3, oliveVolOverrides: {}, oliveRealtimeSpotTriggerPct: 0, underlyings: ['ETH'],
        deriveMaxExpiries: 0, matchExpiryToleranceDays: 1, matchMaxStrikeRelDist: 0.02, oliveMaxTenorDays: 365, ivSpreadThresholdVols: 3,
        minBookSize: 1, maxRelBookWidth: 0.5, nearExpiryDays: 1, deriveTakerFeeBps: 3, solanaFeeUsdc: 0.05, capitalBorrowRateApr: 0.08,
        olivePoolLiquidityUsd: {}, referenceVenues: [] } as unknown as AppConfig,
      derive as never,
      olive as never,
      { recordSignals: () => {}, upsertHealth: () => {}, prune: () => {}, recordEpisodes: () => {} } as never,
      undefined,
      [coincall as never],
    );
    await o.runOnce();
    const rows = o.latest!.rows;
    expect(rows.map((r) => r.pairKey).sort()).toEqual([`ETH-${expiryDate}-3000-C`, `ETH-${expiryDate}-3100-C`]);
    const atm = rows.find((r) => r.strike === 3000)!;
    expect(Object.keys(atm.venues).sort()).toEqual(['coincall', 'derive']);
    expect(o.latest!.health.venues.coincall?.status).toBe('ok');
  });

  it('routes beyond the alternatives reach the gap history and lasting watch, never the payload (row 111)', async () => {
    const venues = ['coincall', 'okx', 'gate', 'paradex', 'aevo'] as const;
    const stepped = (venue: string, i: number) => ({
      ...quote('derive', 3000, 0.5 + 0.02 * i), venue, instrumentId: `${venue}-3000`, bid: 20 + 3 * i, ask: 21 + 3 * i, mark: 20.5 + 3 * i,
    });
    const derive = {
      getInstruments: async () => [inst('derive', 3000)],
      getTickers: async () => [stepped('derive', 0)],
      getHealth: health('derive'),
    };
    const olive = {
      getMarketState: async () => null, getAmmQuote: () => ({ rejected: 'no_olive_state' }), getHealth: health('olive'),
      getRealtimeHealth: () => null, isVolLive: () => true, getCachedLiquidity: () => null, getCachedCapacity: () => null, onSpot: () => () => {},
    };
    const extras = venues.map((venue, i) => ({
      venue,
      getChain: async () => ({ instruments: [{ ...inst('derive', 3000), venue, instrumentId: `${venue}-3000` }], quotes: [stepped(venue, i + 1)] }),
      getHealth: health(venue),
    }));
    const recorded: unknown[] = [];
    const o = new Orchestrator(
      { pollIntervalMs: 15_000, historyRetentionDays: 3, oliveVolOverrides: {}, oliveRealtimeSpotTriggerPct: 0, underlyings: ['ETH'],
        deriveMaxExpiries: 0, matchExpiryToleranceDays: 1, matchMaxStrikeRelDist: 0.02, oliveMaxTenorDays: 365, ivSpreadThresholdVols: 3,
        minBookSize: 1, maxRelBookWidth: 0.5, nearExpiryDays: 1, deriveTakerFeeBps: 3, solanaFeeUsdc: 0.05, capitalBorrowRateApr: 0.08,
        olivePoolLiquidityUsd: {}, referenceVenues: [], lastingAlertMinMs: 0, lastingAlertMinUsdc: 0 } as unknown as AppConfig,
      derive as never,
      olive as never,
      { recordSignals: (r: unknown[]) => recorded.push(...r), upsertHealth: () => {}, prune: () => {}, recordEpisodes: () => {} } as never,
      undefined,
      extras as never,
    );
    await o.runOnce();
    const sig = o.latest!.signals.find((x) => x.strike === 3000)!;
    expect(sig.alternatives!.length).toBeLessThanOrEqual(5);
    expect(sig).not.toHaveProperty('moreRoutes');
    expect(JSON.stringify(recorded)).not.toContain('moreRoutes');
    const shown = new Set([sig, ...sig.alternatives!].map((p) => `${p.buyVenue}->${p.sellVenue}`));
    const watched = o.lasting.snapshot(Date.now()).open.map((r) => `${r.buyVenue}->${r.sellVenue}`);
    expect(watched.length).toBeGreaterThan(shown.size);
    for (const k of shown) expect(watched).toContain(k);
  });

  it('tops up sizes for a reference venue whose chain has none, then re-prices the row', async () => {
    const derive = {
      getInstruments: async () => [inst('derive', 3000)],
      getTickers: async () => [{ ...quote('derive', 3000, 0.7), bid: 20, ask: 21, mark: 20.5 }],
      getHealth: health('derive'),
    };
    const olive = {
      getMarketState: async () => null, getAmmQuote: () => ({ rejected: 'no_olive_state' }), getHealth: health('olive'),
      getRealtimeHealth: () => null, isVolLive: () => true, getCachedLiquidity: () => null, getCachedCapacity: () => null, onSpot: () => () => {},
    };
    // A Deribit-like chain listed in REFERENCE_VENUES: cheap ask, no sizes (→ thin_book until topped up).
    const unsized = { ...quote('derive', 3000, 0.5), venue: 'deribit' as const, instrumentId: 'deribit-3000', bid: 9, ask: 10, bidSize: null, askSize: null };
    const enrichQuotes = vi.fn(async (qs: Array<typeof unsized>) => qs.map((q) => ({ ...q, bidSize: 4, askSize: 3 })));
    const deribit = {
      venue: 'deribit' as const,
      getChain: async () => ({ instruments: [{ ...inst('derive', 3000), venue: 'deribit' as const, instrumentId: 'deribit-3000' }], quotes: [unsized] }),
      enrichQuotes,
      getHealth: health('deribit'),
    };
    const o = new Orchestrator(
      { pollIntervalMs: 15_000, historyRetentionDays: 3, oliveVolOverrides: {}, oliveRealtimeSpotTriggerPct: 0, underlyings: ['ETH'],
        deriveMaxExpiries: 0, matchExpiryToleranceDays: 1, matchMaxStrikeRelDist: 0.02, oliveMaxTenorDays: 365, ivSpreadThresholdVols: 3,
        minBookSize: 1, maxRelBookWidth: 0.5, nearExpiryDays: 1, deriveTakerFeeBps: 3, solanaFeeUsdc: 0.05, capitalBorrowRateApr: 0.08,
        olivePoolLiquidityUsd: {}, referenceVenues: ['deribit'] } as unknown as AppConfig,
      derive as never,
      olive as never,
      { recordSignals: () => {}, upsertHealth: () => {}, prune: () => {}, recordEpisodes: () => {} } as never,
      undefined,
      [deribit as never],
    );
    await o.runOnce();
    expect(enrichQuotes).toHaveBeenCalledTimes(1);
    const sig = o.latest!.signals.find((x) => x.strike === 3000)!;
    expect(sig).toMatchObject({ buyVenue: 'deribit', sellVenue: 'derive', maxExecutableSize: 3 });
    expect(sig.flags).toContain('reference_venue');
    expect(sig.flags).not.toContain('thin_book');
  });

  it('a quiet underlying reads fully every 4th cycle and keeps its rows in between (row 123)', async () => {
    const reads = new Map<string, number>();
    const derive = {
      getInstruments: async (u: string) => {
        reads.set(u, (reads.get(u) ?? 0) + 1);
        return [{ ...inst('derive', 3000), underlying: u }];
      },
      getTickers: async () => [quote('derive', 3000, 0.6)],
      getHealth: health('derive'),
    };
    const olive = {
      getMarketState: async () => null,
      getAmmQuote: () => ({ rejected: 'no_olive_state' }),
      getHealth: health('olive'),
      getRealtimeHealth: () => null,
      isVolLive: () => true,
      getCachedLiquidity: () => null,
      getCachedCapacity: () => null,
      onSpot: () => () => {},
    };
    const o = new Orchestrator(
      { pollIntervalMs: 15_000, historyRetentionDays: 3, oliveVolOverrides: {}, oliveRealtimeSpotTriggerPct: 0, underlyings: ['ETH', 'SPY', 'BTC', 'SOL'],
        deriveMaxExpiries: 0, matchExpiryToleranceDays: 1, matchMaxStrikeRelDist: 0.02, oliveMaxTenorDays: 365, ivSpreadThresholdVols: 3,
        minBookSize: 1, maxRelBookWidth: 0.5, nearExpiryDays: 1, deriveTakerFeeBps: 3, solanaFeeUsdc: 0.05, capitalBorrowRateApr: 0.08,
        olivePoolLiquidityUsd: {}, referenceVenues: [], quietPollEvery: 4, quietHoldMs: 60_000, quietWarmupMs: 0,
        priceAlerts: [{ underlying: 'ETH', op: '>=', level: 9_999 }] } as unknown as AppConfig,
      derive as never,
      olive as never,
      { recordSignals: () => {}, upsertHealth: () => {}, prune: () => {}, recordEpisodes: () => {},
        lastEpisodeByUnderlying: () => [{ underlying: 'SOL', lastTs: Date.now() - 3_600_000 }, { underlying: 'BTC', lastTs: Date.now() - 30_000 }] } as never,
    );
    for (let c = 0; c < 8; c++) {
      await o.runOnce();
      expect(o.latest!.rows.filter((r) => r.underlying === 'SPY')).toHaveLength(1);
    }
    expect(reads.get('ETH')).toBe(8); // a price-alert underlying always reads
    expect(reads.get('SPY')).toBe(3); // its first read, then every 4th cycle
    expect(reads.get('BTC')).toBe(8); // a stored gap 30 s before the start holds it in the fast lane
    expect(reads.get('SOL')).toBe(2); // 1 h before the start, past the 1-min hold: first read, then its staggered turn (cycle 5)
    expect(o.quietUnderlyings()).toEqual(['SPY', 'SOL']);
  });

  it('RFQ candidates are computed on request from the last cycle and cached for it (row 125)', async () => {
    const derive = {
      getInstruments: async () => [inst('derive', 3000)],
      getTickers: async () => [quote('derive', 3000, 0.6)],
      getHealth: health('derive'),
    };
    const olive = {
      getMarketState: async () => null, getAmmQuote: () => ({ rejected: 'no_olive_state' }), getHealth: health('olive'), getRealtimeHealth: () => null,
      isVolLive: () => true, getCachedLiquidity: () => null, getCachedCapacity: () => null, onSpot: () => () => {},
    };
    const o = new Orchestrator(
      { pollIntervalMs: 15_000, historyRetentionDays: 3, oliveVolOverrides: {}, oliveRealtimeSpotTriggerPct: 0, underlyings: ['ETH'],
        deriveMaxExpiries: 0, matchExpiryToleranceDays: 1, matchMaxStrikeRelDist: 0.02, oliveMaxTenorDays: 365, ivSpreadThresholdVols: 3,
        minBookSize: 1, maxRelBookWidth: 0.5, nearExpiryDays: 1, deriveTakerFeeBps: 3, solanaFeeUsdc: 0.05, capitalBorrowRateApr: 0.08,
        olivePoolLiquidityUsd: {}, referenceVenues: [] } as unknown as AppConfig,
      derive as never,
      olive as never,
      { recordSignals: () => {}, upsertHealth: () => {}, prune: () => {}, recordEpisodes: () => {} } as never,
    );
    expect(o.rfqCandidates(null, 10)).toEqual({ ts: null, candidates: [] });
    await o.runOnce();
    const a = o.rfqCandidates('ETH', 10);
    expect(a.ts).toBe(o.latest!.ts);
    expect(o.rfqCandidates('ETH', 10).candidates).toBe(a.candidates); // same cycle: the cached list
    expect(o.rfqCandidates('ETH', 20).candidates).not.toBe(a.candidates);
  });
});

