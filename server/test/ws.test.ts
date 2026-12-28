import { EventEmitter } from 'node:events';
import { gunzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Signal } from '@options-arb/shared';
import { WS_MAX_BUFFERED_BYTES, WS_STUCK_FRAMES, buildHealthRollup, buildKpis, buildServer, sendOrSkip } from '../src/api/server';
import type { AppConfig } from '../src/config';
import type { Orchestrator } from '../src/scheduler';
import type { Storage } from '../src/storage';

const cfg = {
  underlyings: ['SOL', 'ETH'],
  ivSpreadThresholdVols: 3,
  pollIntervalMs: 15_000,
  deriveTakerFeeBps: 3,
  solanaFeeUsdc: 0.05,
  capitalBorrowRateApr: 0.08,
} as unknown as AppConfig;

const storage = { countSignals: () => 0 } as unknown as Storage;

function sig(pairKey: string, underlying: string, overrides: Partial<Signal> = {}): Signal {
  return {
    pairKey, underlying, expiryDate: '20261030', expiryTs: 0, strike: 100, kind: 'call',
    ivSpreadVols: 5, ivSpreadBps: 800, entryPriceUsdc: 1, exitPriceUsdc: 2, edgeUsdc: 1,
    netEdgeUsdc: 0.9, netAfterCapitalUsdc: 0.5, costsUsdc: 0.1, capitalCostUsdc: 0.4,
    maxExecutableSize: 5, totalNetUsdc: 2.5, roiApyPct: 10, settlementBasisUsdc: 0.1,
    expectedEntryUsdc: null, expectedNetAfterCapitalUsdc: null, expectedTotalNetUsdc: null,
    syntheticCrossCheckUsdc: 0, crossCheckDeviationUsdc: 0, bookVsMarkUsdc: 0, score: 5,
    isOpportunity: true, isProfitable: true, buyVenue: 'olive', sellVenue: 'derive', flags: [], ts: 0,
    ...overrides,
  };
}

const signals = [
  sig('SOL-20261030-100-C', 'SOL', { totalNetUsdc: 10 }),
  sig('SOL-20261030-110-C', 'SOL', { buyVenue: 'derive', sellVenue: 'olive', flags: ['direction_limited'], totalNetUsdc: 50 }),
  sig('ETH-20261030-2000-C', 'ETH', { totalNetUsdc: 20, isProfitable: false, isOpportunity: false, netAfterCapitalUsdc: -1 }),
];

function stubOrchestrator(): Orchestrator {
  const orch = new EventEmitter() as unknown as Orchestrator;
  (orch as unknown as { quietUnderlyings: () => string[] }).quietUnderlyings = () => ['SPY'];
  (orch as unknown as { latest: unknown }).latest = {
    ts: 123,
    durationMs: 5,
    rows: [
      { pairKey: 'SOL-20261030-100-C', underlying: 'SOL', expiryTs: 0, expiryDate: '20261030', strike: 100, kind: 'call', matchType: 'exact_match', venues: { derive: { iv: 0.6, bid: 1, ask: 2, mark: 1.5 }, olive: { iv: 0.55, bid: null, ask: null, mark: 1.5 } }, note: 'amm_synthetic', unmatchedReason: undefined },
      { pairKey: 'ETH-20261030-2000-C', underlying: 'ETH', expiryTs: 0, expiryDate: '20261030', strike: 2000, kind: 'call', matchType: 'exact_match', venues: { derive: { iv: 0.5, bid: 1, ask: 2, mark: 1.5 }, olive: { iv: 0.55, bid: null, ask: null, mark: 1.5 } }, note: 'amm_synthetic', unmatchedReason: undefined },
    ],
    signals,
    health: { venues: {}, serverTime: 0, pollIntervalMs: 15000, lastCycleMs: null, lastCycleDurationMs: null },
    spots: { SOL: 100, ETH: 2000 },
    realtime: null,
    oliveCaveats: [],
    config: { ivSpreadThresholdVols: 3, pollIntervalMs: 15000, underlyings: ['SOL', 'ETH'], fees: {}, volPinnedAt: null },
  };
  (orch as unknown as { fullRows: Map<string, unknown> }).fullRows = new Map();
  (orch as unknown as { getSurface: unknown }).getSurface = async () => ({});
  return orch;
}

const servers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

function nextMessage(ws: WebSocket): Promise<any> {
  return new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(String(d)))));
}

describe('buildKpis', () => {
  it('headlines executable clips, counts LP-only rows, and finds the closest non-profitable', () => {
    const k = buildKpis(signals);
    expect(k.topExecutable.map((s) => s.pairKey)).toEqual(['SOL-20261030-100-C']);
    expect(k.topAny.map((s) => s.pairKey)).toEqual(['SOL-20261030-110-C', 'SOL-20261030-100-C']); // by total desc
    expect(k.executableProfitableCount).toBe(1);
    expect(k.lpOnlyProfitableCount).toBe(1);
    expect(k.opportunitiesCount).toBe(2);
    expect(k.totalExecutableUsd).toBe(10);
    expect(k.closest?.pairKey).toBe('ETH-20261030-2000-C');
  });

  it('headlines the expected (marginal-fill) total when it is lower than the quote', () => {
    // The quote says $10 but the fill's own rate impact prices it at $4 —
    // the KPI must headline the honest number and rank by it.
    const withExpected = [
      sig('SOL-20261030-100-C', 'SOL', { totalNetUsdc: 10, expectedTotalNetUsdc: 4 }),
      sig('SOL-20261030-110-C', 'SOL', { totalNetUsdc: 3, expectedTotalNetUsdc: null }),
    ];
    const k = buildKpis(withExpected);
    expect(k.totalExecutableUsd).toBe(4); // not 10, not 13
    expect(k.topExecutable.map((s) => s.pairKey)).toEqual(['SOL-20261030-100-C', 'SOL-20261030-110-C']); // 4 > 3
    // Expected ABOVE the quote (model says the fill is fine) changes nothing.
    const withBetter = [sig('SOL-20261030-100-C', 'SOL', { totalNetUsdc: 10, expectedTotalNetUsdc: 12 })];
    expect(buildKpis(withBetter).totalExecutableUsd).toBe(10);
  });

  it('skips price-distorted rows for the closest signal', () => {
    const withNoise = [
      ...signals,
      sig('SOL-20261030-120-C', 'SOL', { isProfitable: false, isOpportunity: false, netAfterCapitalUsdc: -0.1, flags: ['price_distortion'] }),
    ];
    expect(buildKpis(withNoise).closest?.pairKey).toBe('ETH-20261030-2000-C');
  });
});

describe('/ws per-underlying subscription', () => {
  it('sends a digest-only message on connect, then the subscribed underlying only', async () => {
    const app = await buildServer({ cfg, orchestrator: stubOrchestrator(), storage });
    await app.listen({ port: 0, host: '127.0.0.1' });
    servers.push({ close: () => app.close() });
    const { port } = app.server!.address() as AddressInfo;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const first = await nextMessage(ws); // digest-only on connect
    expect(first.type).toBe('cycle');
    expect(first.rows).toEqual([]);
    expect(first.signals).toEqual([]);
    expect(first.underlying).toBeNull();
    expect(first.kpi.executableProfitableCount).toBe(1);

    ws.send(JSON.stringify({ type: 'subscribe', underlying: 'sol' })); // case-insensitive
    const second = await nextMessage(ws);
    expect(second.underlying).toBe('SOL');
    expect(second.rows).toHaveLength(1);
    expect(second.rows[0].underlying).toBe('SOL');
    // both SOL signals (executable + LP-only), never ETH's
    expect(second.signals).toHaveLength(2);
    expect(second.signals.map((s: Signal) => s.underlying)).toEqual(['SOL', 'SOL']);
    expect(second.kpi.totalExecutableUsd).toBe(10); // digest stays global
    ws.close();
  });

  it('broadcasts per-cycle messages filtered per subscription and keeps invalid ones on the digest', async () => {
    const orch = stubOrchestrator();
    const app = await buildServer({ cfg, orchestrator: orch, storage });
    await app.listen({ port: 0, host: '127.0.0.1' });
    servers.push({ close: () => app.close() });
    const { port } = app.server!.address() as AddressInfo;

    const subbed = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await nextMessage(subbed); // connect digest
    subbed.send(JSON.stringify({ type: 'subscribe', underlying: 'ETH' }));
    await nextMessage(subbed); // subscribe echo

    const idle = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await nextMessage(idle); // connect digest

    // invalid underlying must not change the subscription
    subbed.send(JSON.stringify({ type: 'subscribe', underlying: 'DOGE' }));

    // Arm the listeners BEFORE emitting — the broadcast is synchronous and
    // the messages can arrive before a post-emit once() listener attaches.
    const subbedNext = nextMessage(subbed);
    const idleNext = nextMessage(idle);
    (orch as unknown as EventEmitter).emit('cycle', {
      ts: 456, durationMs: 6,
      rows: [
        { pairKey: 'SOL-20261030-100-C', underlying: 'SOL' },
        { pairKey: 'ETH-20261030-2000-C', underlying: 'ETH' },
      ],
      signals,
      health: null, spots: {}, realtime: null, oliveCaveats: [],
      config: { ivSpreadThresholdVols: 3, pollIntervalMs: 15000, underlyings: ['SOL', 'ETH'], fees: {}, volPinnedAt: null },
    });

    const subbedMsg = await subbedNext;
    expect(subbedMsg.underlying).toBe('ETH'); // DOGE did not override
    expect(subbedMsg.rows).toHaveLength(1);
    expect(subbedMsg.rows[0].underlying).toBe('ETH');

    const idleMsg = await idleNext;
    expect(idleMsg.underlying).toBeNull();
    expect(idleMsg.rows).toEqual([]);
    expect(idleMsg.kpi).toBeDefined();

    subbed.close();
    idle.close();
  });

  it('filters /api/overview?underlying= and keeps the no-param form full', async () => {
    const app = await buildServer({ cfg, orchestrator: stubOrchestrator(), storage });
    await app.listen({ port: 0, host: '127.0.0.1' });
    servers.push({ close: () => app.close() });
    const { port } = app.server!.address() as AddressInfo;

    const filtered = await (await fetch(`http://127.0.0.1:${port}/api/overview?underlying=SOL`)).json();
    expect(filtered.underlying).toBe('SOL');
    expect(filtered.rows).toHaveLength(1);
    expect(filtered.signals).toHaveLength(2); // both SOL signals
    expect(filtered.kpi.executableProfitableCount).toBe(1);

    const invalid = await (await fetch(`http://127.0.0.1:${port}/api/overview?underlying=DOGE`)).json();
    expect(invalid.underlying).toBe('SOL'); // normalized to the first configured

    // The dashboard's first load names none: it opens on the best clip's underlying, whatever the configured order.
    const etherFirst = await buildServer({ cfg: { ...cfg, underlyings: ['ETH', 'SOL'] }, orchestrator: stubOrchestrator(), storage });
    servers.push({ close: () => etherFirst.close() });
    const opened = (await etherFirst.inject({ url: '/api/overview?underlying=' })).json();
    expect(opened.kpi.topExecutable[0].underlying).toBe('SOL');
    expect(opened.underlying).toBe('SOL');
    expect((await etherFirst.inject({ url: '/api/overview?underlying=DOGE' })).json().underlying).toBe('ETH');

    const full = await (await fetch(`http://127.0.0.1:${port}/api/overview`)).json();
    expect(full.underlying).toBeNull();
    expect(full.rows).toHaveLength(2);
    expect(full.signals).toHaveLength(3);
  });

  it('rejects /api/surface for unconfigured underlyings (no upstream call per junk value)', async () => {
    const orch = stubOrchestrator();
    const asked: string[] = [];
    (orch as unknown as { getSurface: unknown }).getSurface = async (u: string) => (asked.push(u), {});
    const app = await buildServer({ cfg, orchestrator: orch, storage });
    await app.listen({ port: 0, host: '127.0.0.1' });
    servers.push({ close: () => app.close() });
    const { port } = app.server!.address() as AddressInfo;

    expect((await fetch(`http://127.0.0.1:${port}/api/surface?underlying=junk123`)).status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${port}/api/surface?underlying=eth`)).status).toBe(200);
    expect(asked).toEqual(['ETH']);
  });
});

describe('sendOrSkip — /ws backpressure', () => {
  const socket = (bufferedAmount: number) => ({ bufferedAmount, send: vi.fn(), terminate: vi.fn() });

  it('sends to a client that keeps up and resets its lag', () => {
    const s = socket(0);
    const state = { lagging: 5 };
    sendOrSkip(s, state, 'frame');
    expect(s.send).toHaveBeenCalledWith('frame');
    expect(state.lagging).toBe(0);
  });

  it('skips frames for a client still holding the last one, then drops it when stuck', () => {
    const s = socket(WS_MAX_BUFFERED_BYTES + 1);
    const state = { lagging: 0 };
    for (let i = 0; i < WS_STUCK_FRAMES - 1; i++) sendOrSkip(s, state, 'frame');
    expect(s.send).not.toHaveBeenCalled();
    expect(s.terminate).not.toHaveBeenCalled();
    sendOrSkip(s, state, 'frame');
    expect(s.terminate).toHaveBeenCalledTimes(1);
  });
});

describe('buildKpis — pool-aware Σ', () => {
  it('sums each pool\'s best clip, not per-row totals (shared custody)', () => {
    const rows = [
      sig('SOL-20261030-100-C', 'SOL', { totalNetUsdc: 10 }),
      sig('SOL-20261030-110-C', 'SOL', { totalNetUsdc: 7 }),   // same pool — must NOT add
      sig('ETH-20261030-2000-C', 'ETH', { totalNetUsdc: 4 }),
      sig('ETH-20261030-2100-C', 'ETH', { buyVenue: 'derive', sellVenue: 'olive', flags: ['direction_limited'], totalNetUsdc: 99 }), // not executable
    ];
    const k = buildKpis(rows);
    expect(k.totalExecutableUsd).toBe(14); // SOL best 10 + ETH best 4
    expect(k.executableProfitableCount).toBe(3);
  });

  it('book-to-book pairs share no pool: each contract adds in full beside its Olive pool\'s best (row 108)', () => {
    const rows = [
      sig('NVDA-20261216-127-P', 'NVDA', { buyVenue: 'derive', sellVenue: 'hypercall', totalNetUsdc: 14 }),
      sig('NVDA-20261216-128-P', 'NVDA', { buyVenue: 'derive', sellVenue: 'hypercall', totalNetUsdc: 13 }),
      sig('NVDA-20261216-130-C', 'NVDA', { totalNetUsdc: 5 }), // Olive pool
      sig('NVDA-20261216-135-C', 'NVDA', { totalNetUsdc: 3 }), // same Olive pool — must NOT add
    ];
    expect(buildKpis(rows).totalExecutableUsd).toBe(32);
  });

  it('a pool whose best clip loses at the expected fill contributes nothing (live 2026-10-27 regression)', () => {
    // Live: every BTC/ZEC row was quote-profitable but priced at a loss by
    // the marginal-fill model; Σ headlined −$16.87 and the count read 28.
    const rows = [
      sig('BTC-20261106-80000-C', 'BTC', { totalNetUsdc: 3, expectedTotalNetUsdc: -16.12 }),
      sig('ZEC-20261106-1300-C', 'ZEC', { totalNetUsdc: 1, expectedTotalNetUsdc: -2.21 }),
      sig('ETH-20261106-2200-P', 'ETH', { totalNetUsdc: 2.19, expectedTotalNetUsdc: 1.46 }),
      sig('ETH-20261106-2200-C', 'ETH', { totalNetUsdc: 2.98, expectedTotalNetUsdc: -5.21 }),
    ];
    const k = buildKpis(rows);
    expect(k.totalExecutableUsd).toBe(1.46);
    expect(k.executableProfitableCount).toBe(1);
    expect(k.topExecutable.map((s) => s.pairKey)).toEqual(['ETH-20261106-2200-P']);
  });

  it('keeps untradeable rows out of the headline', () => {
    const rows = [
      sig('SOL-20261030-100-C', 'SOL', { totalNetUsdc: 50, flags: ['stale'] }),
      sig('SOL-20261030-110-C', 'SOL', { totalNetUsdc: 40, flags: ['one_sided'] }),
      sig('SOL-20261030-120-C', 'SOL', { totalNetUsdc: 30, flags: ['no_book'] }),
      sig('SOL-20261030-125-C', 'SOL', { totalNetUsdc: 20, flags: ['fill_model_skipped'] }),
      sig('SOL-20261030-130-C', 'SOL', { totalNetUsdc: 2 }),
    ];
    const k = buildKpis(rows);
    expect(k.totalExecutableUsd).toBe(2);
    expect(k.executableProfitableCount).toBe(1);
    expect(k.topAny.map((s) => s.pairKey)).toEqual(['SOL-20261030-130-C']);
  });
});

describe('buildHealthRollup', () => {
  const NOW = 10_000_000;
  const venue = (status: string) => ({ venue: 'x', source: 'x', status, lastSuccessTs: NOW, lastError: null });
  const health = (over: Record<string, unknown> = {}, venues: Record<string, unknown> = {}) => ({
    venues: { derive: venue('ok'), olive: venue('ok'), ...venues }, serverTime: NOW, pollIntervalMs: 15_000,
    lastCycleMs: NOW - 5_000, lastCycleDurationMs: 15_000, ...over,
  }) as never;
  const base = { oliveCaveats: [] as string[], pollIntervalMs: 15_000, now: NOW };

  it('is ok when venues, cycle and stream are all fresh', () => {
    const r = buildHealthRollup({ ...base, health: health(), realtime: { status: 'live', statusSinceMs: NOW - 1e6, lastFrameAgeMs: 100, assets: [] } });
    expect(r).toEqual({ status: 'ok', reasons: [], warnings: [] });
  });

  it('degrades on a realtime stream stuck reconnecting (the 7.6-day live case)', () => {
    const r = buildHealthRollup({ ...base, health: health(), realtime: { status: 'reconnecting', statusSinceMs: NOW - 659_926_729, lastFrameAgeMs: 659_926_729, assets: [] } });
    expect(r.status).toBe('degraded');
    expect(r.reasons[0]).toMatch(/^realtime_reconnecting_/);
  });

  it('degrades on a stream that flaps but never delivers a ticker (the live 2026-10-27 case)', () => {
    // statusSinceMs resets every ~24 s reconnect, so the status-age check alone never fires.
    const r = buildHealthRollup({ ...base, health: health(), realtime: { status: 'reconnecting', statusSinceMs: NOW - 1_000, lastFrameAgeMs: 1_000, tickerSilenceMs: 1_209_600_000, assets: [] } });
    expect(r.status).toBe('degraded');
    expect(r.reasons).toEqual(['realtime_no_ticker_1209600s']);
  });

  it('degrades on a "live" stream that has stopped delivering prices', () => {
    const r = buildHealthRollup({ ...base, health: health(), realtime: { status: 'live', statusSinceMs: NOW - 1e6, lastFrameAgeMs: 100, tickerSilenceMs: 300_000, assets: [] } });
    expect(r.status).toBe('degraded');
    expect(r.reasons).toEqual(['realtime_no_ticker_300s']);
  });

  it('is ok for a live stream with fresh tickers, or a slow first ticker, or a stopped stream', () => {
    const rt = (over: Record<string, unknown>) => ({ status: 'live', statusSinceMs: NOW - 1e6, lastFrameAgeMs: 100, tickerSilenceMs: 500, assets: [], ...over });
    expect(buildHealthRollup({ ...base, health: health(), realtime: rt({}) }).status).toBe('ok');
    expect(buildHealthRollup({ ...base, health: health(), realtime: rt({ status: 'connecting', statusSinceMs: NOW - 5_000, tickerSilenceMs: 60_000 }) }).status).toBe('ok');
    expect(buildHealthRollup({ ...base, health: health(), realtime: rt({ status: 'stopped', tickerSilenceMs: null }) }).status).toBe('ok');
  });

  it('reports one reason when both the status and the silence are stale', () => {
    const r = buildHealthRollup({ ...base, health: health(), realtime: { status: 'reconnecting', statusSinceMs: NOW - 659_926_729, lastFrameAgeMs: 659_926_729, tickerSilenceMs: 659_926_729, assets: [] } });
    expect(r.reasons).toHaveLength(1);
    expect(r.reasons[0]).toMatch(/^realtime_reconnecting_/);
  });

  it('tolerates a brief reconnect', () => {
    const r = buildHealthRollup({ ...base, health: health(), realtime: { status: 'reconnecting', statusSinceMs: NOW - 10_000, lastFrameAgeMs: 10_000, assets: [] } });
    expect(r.status).toBe('ok');
  });

  it('degrades on a stale cycle, a non-ok venue, or a frozen market file', () => {
    const r = buildHealthRollup({ ...base, oliveCaveats: ['market_file_stale'], realtime: null,
      health: health({ lastCycleMs: NOW - 60_000 }, { derive: venue('stale') }) });
    expect(r.status).toBe('degraded');
    expect(r.reasons).toEqual(['derive_stale', 'cycle_stale_60s', 'market_file_stale']);
  });

  it('an additional venue being down warns but does not degrade (a restart cannot fix it)', () => {
    const r = buildHealthRollup({ ...base, realtime: null, health: health({}, { hypercall: venue('error') }) });
    expect(r).toEqual({ status: 'ok', reasons: [], warnings: ['hypercall_error'] });
  });

  it('reports starting before the first cycle', () => {
    expect(buildHealthRollup({ ...base, health: null, realtime: null }).status).toBe('starting');
  });
});

describe('/api/health', () => {
  it('answers without touching storage (the watchdog restarts the service on a slow answer)', async () => {
    const untouchable = new Proxy({}, {
      get: (_t, prop) => {
        throw new Error(`health touched storage.${String(prop)}`);
      },
    }) as Storage;
    const app = await buildServer({ cfg, orchestrator: stubOrchestrator(), storage: untouchable });
    const res = await app.inject({ url: '/api/health' });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('signalsStored');
  });

  it('reports the runtime: last cycle steps, memory; event-loop delay once a minute has passed', async () => {
    const orch = stubOrchestrator();
    (orch as unknown as { lastCycleSteps: Record<string, number> }).lastCycleSteps = { underlyings: 9000, persist: 40 };
    const app = await buildServer({ cfg, orchestrator: orch, storage: {} as Storage });
    const body = (await app.inject({ url: '/api/health' })).json();
    await app.close();
    expect(body.runtime.cycleStepsMs).toEqual({ underlyings: 9000, persist: 40 });
    expect(body.runtime.quietUnderlyings).toEqual(['SPY']);
    expect(body.runtime.eventLoopLastMinute).toBeNull();
    expect(body.runtime.rssMb).toBeGreaterThan(0);
    expect(body.runtime.heapUsedMb).toBeGreaterThan(0);
  });
});

describe('/api/rfq-flips (row 128)', () => {
  it('serves the last result, and says when the watcher is off', async () => {
    const latest = { ts: 5, flips: [], lastError: null };
    for (const [flips, want] of [[{ latest: () => latest }, latest], [undefined, { ts: null, flips: [], lastError: 'disabled' }]] as const) {
      const app = await buildServer({ cfg, orchestrator: stubOrchestrator(), storage, flips });
      try {
        expect((await app.inject({ url: '/api/rfq-flips' })).json()).toEqual(want);
      } finally {
        await app.close();
      }
    }
  });
});

describe('/api/rfq-candidates (row 125)', () => {
  it('passes the underlying and size through, defaults the size to 10, and refuses a bad size or an unknown underlying', async () => {
    const orch = stubOrchestrator();
    const calls: Array<[string | null, number]> = [];
    (orch as unknown as { rfqCandidates: (u: string | null, n: number) => unknown }).rfqCandidates = (u, n) => {
      calls.push([u, n]);
      return { ts: 123, candidates: [] };
    };
    const app = await buildServer({ cfg, orchestrator: orch, storage });
    try {
      expect((await app.inject({ url: '/api/rfq-candidates?underlying=sol&size=250' })).json()).toEqual({ ts: 123, candidates: [] });
      await app.inject({ url: '/api/rfq-candidates' });
      expect(calls).toEqual([['SOL', 250], [null, 10]]);
      expect((await app.inject({ url: '/api/rfq-candidates?size=-1' })).statusCode).toBe(400);
      expect((await app.inject({ url: '/api/rfq-candidates?size=abc' })).statusCode).toBe(400);
      expect((await app.inject({ url: '/api/rfq-candidates?underlying=NOPE' })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('/api/rfq-prints (row 126)', () => {
  it('filters by underlying, summarises, and says when the feed is off', async () => {
    const base = { venue: 'derive' as const, instrumentId: 'x', pairKey: null, price: 1, size: 1, mark: 1, legs: 1 };
    const prints = [
      { ...base, underlying: 'SOL', ts: 2, side: 'buy' as const, vsMark: 0.05 },
      { ...base, underlying: 'SOL', ts: 1, side: 'sell' as const, vsMark: -0.02 },
    ];
    const seen: Array<string | null | undefined> = [];
    const rfqPrints = { list: (u?: string | null) => (seen.push(u), prints), lastPollAt: 9, lastError: { derive: null, okx: 'HTTP 429' } };
    const app = await buildServer({ cfg, orchestrator: stubOrchestrator(), storage, rfqPrints });
    const off = await buildServer({ cfg, orchestrator: stubOrchestrator(), storage });
    try {
      const body = (await app.inject({ url: '/api/rfq-prints?underlying=sol' })).json();
      expect(seen).toEqual(['SOL']);
      expect(body.prints).toHaveLength(2);
      expect(body.summary).toEqual([{ venue: 'derive', underlying: 'SOL', count: 2, buys: 1, sells: 1, medianBuyVsMark: 0.05, medianSellVsMark: -0.02, lastTs: 2 }]);
      expect(body.lastError).toEqual({ derive: null, okx: 'HTTP 429' });
      expect((await app.inject({ url: '/api/rfq-prints?underlying=NOPE' })).statusCode).toBe(400);
      expect((await off.inject({ url: '/api/rfq-prints' })).json()).toEqual({ prints: [], summary: [], lastPollAt: null, lastError: 'disabled' });
    } finally {
      await app.close();
      await off.close();
    }
  });
});

describe('compression', () => {
  // A BTC overview is ~3 MB of JSON; the dashboard used to fetch it uncompressed.
  it('gzips a large /api/overview for a client that accepts it, and leaves it plain otherwise', async () => {
    const orch = stubOrchestrator();
    const latest = (orch as unknown as { latest: { rows: Array<Record<string, unknown>> } }).latest;
    const base = latest.rows[0]!;
    for (let i = 0; i < 40; i++) latest.rows.push({ ...base, pairKey: `SOL-20261030-${200 + i}-C`, strike: 200 + i });
    const app = await buildServer({ cfg, orchestrator: orch, storage });
    try {
      const gz = await app.inject({ url: '/api/overview?underlying=SOL', headers: { 'accept-encoding': 'gzip' } });
      expect(gz.headers['content-encoding']).toBe('gzip');
      const body = JSON.parse(gunzipSync(gz.rawPayload).toString('utf8'));
      expect(body.rows.length).toBe(41);
      const plain = await app.inject({ url: '/api/overview?underlying=SOL' });
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect(plain.json().rows.length).toBe(41);
      expect(gz.rawPayload.length).toBeLessThan(plain.rawPayload.length / 3);
    } finally {
      await app.close();
    }
  });

  it('answers a browser that offers brotli with gzip', async () => {
    const orch = stubOrchestrator();
    const latest = (orch as unknown as { latest: { rows: Array<Record<string, unknown>> } }).latest;
    const base = latest.rows[0]!;
    for (let i = 0; i < 40; i++) latest.rows.push({ ...base, pairKey: `SOL-20261030-${200 + i}-C`, strike: 200 + i });
    const app = await buildServer({ cfg, orchestrator: orch, storage });
    try {
      const res = await app.inject({ url: '/api/overview?underlying=SOL', headers: { 'accept-encoding': 'br, gzip, deflate, zstd' } });
      expect(res.headers['content-encoding']).toBe('gzip');
    } finally {
      await app.close();
    }
  });

  it('negotiates permessage-deflate on /ws', async () => {
    const app = await buildServer({ cfg, orchestrator: stubOrchestrator(), storage });
    await app.listen({ port: 0, host: '127.0.0.1' });
    servers.push({ close: () => app.close() });
    const { port } = app.server!.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve) => ws.once('open', resolve));
    expect(ws.extensions).toContain('permessage-deflate');
    ws.close();
  });
});

describe('position monitor endpoints', () => {
  const relayCfg = { ...cfg, deriveBaseUrl: 'https://derive.test/v3' } as AppConfig;
  afterEach(() => vi.unstubAllGlobals());

  it('/api/held-rows returns every row of each named contract, whatever the underlying', async () => {
    const app = await buildServer({ cfg, orchestrator: stubOrchestrator(), storage });
    try {
      const body = (await app.inject({ url: '/api/held-rows?c=SOL-20261030-100-C,ETH-20261030-2000-C,BAD' })).json();
      expect(body.rows.map((r: { pairKey: string }) => r.pairKey).sort()).toEqual(['ETH-20261030-2000-C', 'SOL-20261030-100-C']);
      expect((await app.inject({ url: '/api/held-rows?c=SOL-20261030-100-P' })).json().rows).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("/api/derive-account relays a wallet to get_subaccounts and an id to margin_watch, in the request body", async () => {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ result: { ok: url.endsWith('get_subaccounts') ? 'ids' : 'account' } }), { status: 200 });
    }));
    const app = await buildServer({ cfg: relayCfg, orchestrator: stubOrchestrator(), storage });
    try {
      const wallet = '0x' + 'ab'.repeat(20);
      expect((await app.inject({ method: 'POST', url: '/api/derive-account', payload: { wallet } })).json()).toEqual({ result: { ok: 'ids' } });
      expect((await app.inject({ method: 'POST', url: '/api/derive-account', payload: { subaccountId: 7 } })).json()).toEqual({ result: { ok: 'account' } });
      expect(calls).toEqual([
        { url: 'https://derive.test/v3/public/get_subaccounts', body: { wallet } },
        { url: 'https://derive.test/v3/public/margin_watch', body: { subaccount_id: 7 } },
      ]);
    } finally {
      await app.close();
    }
  });

  it('/api/derive-account refuses anything but a wallet address or a positive integer id, and reports Derive errors as 502', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: -32602, message: 'Invalid params' } }), { status: 200 })));
    const app = await buildServer({ cfg: relayCfg, orchestrator: stubOrchestrator(), storage });
    try {
      for (const payload of [{}, { wallet: '0x123' }, { subaccountId: -1 }, { subaccountId: 1.5 }, { subaccountId: '7' }])
        expect((await app.inject({ method: 'POST', url: '/api/derive-account', payload })).statusCode).toBe(400);
      const res = await app.inject({ method: 'POST', url: '/api/derive-account', payload: { subaccountId: 7 } });
      expect(res.statusCode).toBe(502);
      expect(res.json().error).toContain('Invalid params');
    } finally {
      await app.close();
    }
  });
});
