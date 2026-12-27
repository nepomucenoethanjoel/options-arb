import { EventEmitter } from 'node:events';
import {
  HEADLINE_BLOCKING_FLAGS,
  isUsEquitySessionOpen,
  VENUE_SPECS,
  sampleSviSlice,
  type MatchRow,
  type MatchRowLite,
  type FutureQuote,
  type OptionInstrument,
  type OptionQuote,
  type ParitySignal,
  type RfqCandidate,
  type Signal,
  type Venue,
  type VenueHealthSnapshot,
} from '@options-arb/shared';
import type { OptionsVenueAdapter, PairAlternative } from '@options-arb/shared';
import type { AppConfig } from './config';
import type { DeriveAdapter } from './adapters/derive';
import type { AmmQuoteResult, OliveAdapter } from './adapters/olive';
import { pruneHistory } from './historyPrune';
import { matchChain } from './matching/engine';
import { computeSignals, computeSignalsYielding, isPersistWorthy } from './signals/engine';
import { effectivePrices } from './signals/bestVenue';
import { surfaceFlags } from './signals/surfaceChecks';
import { computeParity } from './signals/parity';
import { feeModels, type VenueFeeModel } from './signals/fees';
import { withDeadline, yieldToEventLoop } from './util';
import { LatestChains } from './latestChains';
import type { Storage } from './storage';
import type { Alerter } from './alerts';
import { EpisodeTracker, flickerGapMs, underlyingActive } from './episodes';
import { QuietLane } from './quietLane';
import { findRfqCandidates } from './rfqCandidates';
import { LastingWatch, formatIncident, groupIncidents, loadLastingState, saveLastingState } from './lastingWatch';
import { PriceAlertWatcher, formatPriceAlert } from './priceAlerts';

/** Incidents posted per cycle; the rest stay due (Discord allows ~5 posts / 2 s per webhook). */
const LASTING_MAX_PER_CYCLE = 4;
const LASTING_SAVE_MS = 60_000;

/** Compact projection for the WS push — full rows stay server-side. */
export function toLiteRows(rows: MatchRow[], pricing?: Omit<Parameters<typeof effectivePrices>[2], 'spot'> & { spots: Record<string, number | null> }): MatchRowLite[] {
  return rows.map((r) => ({
    pairKey: r.pairKey,
    underlying: r.underlying,
    expiryTs: r.expiryTs,
    expiryDate: r.expiryDate,
    strike: r.strike,
    kind: r.kind,
    matchType: r.matchType,
    venues: Object.fromEntries(
      Object.entries(r.legs).map(([v, leg]) => {
        const base = { iv: leg?.quote?.iv ?? null, bid: leg?.quote?.bid ?? null, ask: leg?.quote?.ask ?? null, mark: leg?.quote?.mark ?? null };
        if (!pricing) return [v, base];
        const eff = effectivePrices(r, v as Venue, { ...pricing, spot: pricing.spots[r.underlying] ?? null });
        return [
          v,
          {
            ...base,
            buyEff: eff.buyEff != null ? Math.round(eff.buyEff * 1e4) / 1e4 : null,
            sellEff: eff.sellEff != null ? Math.round(eff.sellEff * 1e4) / 1e4 : null,
            askSize: leg?.quote?.askSize ?? null,
            bidSize: leg?.quote?.bidSize ?? null,
            ...(eff.flags.length > 0 ? { flags: eff.flags } : {}),
          },
        ];
      }),
    ),
    note: r.legs.olive?.note,
    unmatchedReason: r.unmatchedReason,
  }));
}

/**
 * toLiteRows with a turn of the event loop every `chunk` rows: the same rows. Building ~28k lite rows took
 * 0.9–2.6 s in one stretch on the VPS (2026-12-19, /api/health runtime.cycleStepsMs.payload), whose vCPU runs
 * this code ~15× slower than a desktop.
 */
export async function toLiteRowsYielding(
  rows: MatchRow[],
  pricing: Parameters<typeof toLiteRows>[1],
  yieldFn: () => Promise<void>,
  chunk = 2000,
): Promise<MatchRowLite[]> {
  const out: MatchRowLite[] = [];
  for (let i = 0; i < rows.length; i += chunk) {
    if (i > 0) await yieldFn();
    out.push(...toLiteRows(rows.slice(i, i + chunk), pricing));
  }
  return out;
}

export interface CyclePayload {
  ts: number;
  durationMs: number;
  rows: MatchRowLite[];
  signals: Signal[];
  /** Cross-venue put-call parity (served by /api/parity, not pushed over WS). */
  parity: ParitySignal[];
  health: VenueHealthSnapshot;
  spots: Record<string, number | null>;
  /** Olive socket.io ticker stream status (null when disabled). */
  realtime: { status: string; statusSinceMs?: number; lastFrameAgeMs: number | null; tickerSilenceMs?: number | null; assets: string[] } | null;
  oliveCaveats: string[];
  config: {
    ivSpreadThresholdVols: number;
    pollIntervalMs: number;
    underlyings: string[];
    fees: Record<string, unknown>;
  /** USD per USDT the cycle priced with (row 129). */
  usdtUsd?: number | null;
  /** When static vol overrides are in use: when they were pinned (ms), for staleness display. Null when vol is live. */
  volPinnedAt: number | null;
  };
}

export interface SurfacePayload {
  underlying: string;
  expiryDate: string | null;
  deriveQuotes: Array<{ strike: number; kind: 'call' | 'put'; iv: number | null; bid: number | null; ask: number | null }>;
  deriveSvi: Array<{ strike: number; iv: number }>;
  oliveModelVol: number | null;
  oliveSpot: number | null;
  oliveBounds: { lower: number; upper: number } | null;
}

export interface UnderlyingResult {
  underlying: string;
  rows: MatchRow[];
  signals: Signal[];
  parity: ParitySignal[];
  spot: number | null;
  oliveCaveats: string[];
}

/**
 * A slow-lane underlying's last result, reused for this cycle (quietLane.ts, row 123). Rows and quotes keep
 * their own timestamps; the stale check is re-run against `now`, so a reused signal whose leg quote aged past
 * `staleQuoteMs` is flagged `stale` (non-executable) exactly as a fresh computation would flag it.
 */
export function reuseResult(r: UnderlyingResult, now: number, staleQuoteMs: number): UnderlyingResult {
  const rows = new Map(r.rows.map((row) => [row.pairKey, row]));
  for (const s of r.signals) {
    if (s.flags.includes('stale')) continue;
    const row = rows.get(s.pairKey);
    const aged = [s.buyVenue, s.sellVenue].some((v) => {
      if (v == null || VENUE_SPECS[v].quoteKind === 'amm_synthetic') return false;
      const ts = row?.legs[v]?.quote?.ts;
      return ts != null && ts < now - staleQuoteMs;
    });
    if (!aged) continue;
    s.flags = [...s.flags, 'stale'];
    s.isOpportunity = false;
  }
  return r;
}

/** At most one realtime-triggered early cycle per 30 s (Derive rate budget). */
const EARLY_CYCLE_COOLDOWN_MS = 30_000;
/** Full-sweep cadence: unchanged rows get re-persisted at least this often. */
const PERSIST_FULL_INTERVAL_MS = 10 * 60_000;
/** Min spacing between "interesting row" persistence bursts. */
const PERSIST_INTERESTING_INTERVAL_MS = 60_000;
/** Hard floor for UNCHANGED non-worthy rows (every pair keeps ≥1 point/hour
 * even when its 0.05-vol signature never moves — enough for trend context,
 * while the 10-min sweep × ~900 rows alone was 131k writes/day). */
const PERSIST_HARD_FLOOR_MS = 60 * 60_000;

/**
 * Burst-change signature: chart-visible resolution of the spread plus the
 * profitability/opportunity regime, flags and clip total. Rows whose
 * signature is unchanged since their last persist skip the write (they
 * would be duplicate flat points — persistence was writing ~100-160k
 * rows/day, most of them identical). Retention default is 7 days: the
 * history charts max out at a 7-day window, so anything older is dead
 * weight nothing reads.
 */
function burstSignature(s: Signal): string {
  return [
    Math.round((s.ivSpreadVols ?? 0) * 5), // 0.2-vol chart resolution
    s.isOpportunity ? 1 : 0,
    s.isProfitable ? 1 : 0,
    Math.round((s.totalNetUsdc ?? 0) * 5),
    s.flags.join(','),
  ].join('|');
}

/**
 * Orchestrates one polling cycle:
 *   fetch Derive chain + tickers + Olive market state → match → signal →
 *   persist → broadcast (WS) → alerts.
 * Never throws; venue failures land in the health snapshot.
 */

const PRUNE_FIRST_DELAY_MS = 2 * 60_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;
export class Orchestrator extends EventEmitter {
  latest: CyclePayload | null = null;
  /** Full-detail rows (quotes, greeks) keyed by pair — served via /api/pair. */
  fullRows = new Map<string, MatchRow>();
  private busy = false;
  /** Synchronous time of each post-read cycle step, last cycle (ms) — /api/health `runtime.cycleStepsMs`. */
  lastCycleSteps: Record<string, number> = {};
  private readonly venueChains = new LatestChains<Awaited<ReturnType<NonNullable<OptionsVenueAdapter['getChain']>>> | undefined>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private pruneTimer: NodeJS.Timeout | null = null;
  readonly episodes: EpisodeTracker;
  readonly lasting: LastingWatch;
  private readonly priceAlerts: PriceAlertWatcher;
  readonly quietLane: QuietLane;
  /** Each underlying's last full result: a slow-lane cycle reuses it (quietLane.ts). */
  private readonly lastResults = new Map<string, UnderlyingResult>();

  constructor(
    private readonly cfg: AppConfig,
    private readonly derive: DeriveAdapter,
    private readonly olive: OliveAdapter,
    private readonly storage: Storage,
    private readonly alerter?: Alerter,
    /** Additional listed venues (whole-chain getChain), polled alongside Derive. */
    private readonly extraVenues: OptionsVenueAdapter[] = [],
    /** Listing & vol-gap watcher (row 104): fed each cycle's matched rows. */
    private readonly listingWatch?: {
      observeCycle(rows: Iterable<MatchRow>, now: number, staleMs: number, fees?: Partial<Record<Venue, VenueFeeModel>>): Promise<string[]>;
    },
    /** USD per USDT, for the USD/USDT settlement gap (row 129). */
    private readonly usdtRate?: { latest(): number | null; refresh(): Promise<void> },
  ) {
    super();
    this.episodes = new EpisodeTracker(storage);
    this.lasting = new LastingWatch({
      minMs: cfg.lastingAlertMinMs ?? 5 * 60_000,
      minUsdc: cfg.lastingAlertMinUsdc ?? 25,
      joinMs: flickerGapMs(cfg.pollIntervalMs),
      realertMs: cfg.lastingRealertMs,
      makerMinMs: cfg.lastingMakerMinMs,
      instantUsdc: cfg.lastingInstantUsdc,
      minPer1000Usdc: cfg.lastingMinPer1000Usdc,
      minNowUsdc: cfg.lastingMinNowUsdc,
    });
    const saved = cfg.lastingStateFile ? loadLastingState(cfg.lastingStateFile) : null;
    if (saved) this.lasting.restore(saved);
    this.priceAlerts = new PriceAlertWatcher(cfg.priceAlerts ?? [], cfg.priceAlertRearmPct ?? 0.01);
    this.quietLane = new QuietLane(
      cfg.quietPollEvery ?? 1,
      cfg.quietHoldMs ?? 24 * 60 * 60_000,
      new Set((cfg.priceAlerts ?? []).map((r) => r.underlying)),
      Date.now() + (cfg.quietWarmupMs ?? 5 * 60_000),
    );
    if (this.quietLane.enabled) {
      try {
        for (const { underlying, lastTs } of storage.lastEpisodeByUnderlying?.(Date.now() - (cfg.quietHoldMs ?? 24 * 60 * 60_000)) ?? []) {
          this.quietLane.seed(underlying, lastTs);
        }
      } catch (err) {
        console.warn('[scheduler] quiet lane seed failed:', err instanceof Error ? err.message : err);
      }
    }
    // Static vol pins age — surface when they were set so the UI can nag.
    this.volPinnedAt = Object.keys(cfg.oliveVolOverrides).length > 0 ? Date.now() : null;
  }

  private readonly volPinnedAt: number | null;

  /** Process start — episodes are only measured while the process runs. */
  startedAt: number | null = null;

  start(): void {
    this.running = true;
    this.startedAt = Date.now();
    void this.loop();
    this.schedulePrune(PRUNE_FIRST_DELAY_MS);
    this.watchRealtime();
  }

  /**
   * Self-chaining cadence: the next cycle is scheduled from when this one
   * STARTED, never overlapping. setInterval dropped every tick that landed
   * while a cycle was still busy — a 15.2 s cycle on a 15 s interval ran
   * every 30 s.
   */
  private async loop(): Promise<void> {
    const t0 = Date.now();
    try {
      await this.runOnce();
    } catch (err) {
      // A throwing cycle must not end the chain (setInterval never did).
      console.warn('[scheduler] cycle failed:', err instanceof Error ? err.message : err);
    }
    if (!this.running) return;
    const delay = Math.max(0, this.cfg.pollIntervalMs - (Date.now() - t0));
    this.timer = setTimeout(() => void this.loop(), delay);
  }

  /**
   * History prune: first a couple of minutes after start, then hourly, in slices (historyPrune.ts). Counting
   * the first hour from start meant a server restarting more often than hourly never pruned at all (2026-12-21:
   * 141 restarts in 20 h, the signals table 18 h past its retention).
   */
  private schedulePrune(delayMs: number): void {
    this.pruneTimer = setTimeout(() => {
      const cutoff = Date.now() - this.cfg.historyRetentionDays * 86_400_000;
      void pruneHistory(this.storage, cutoff, { stopped: () => !this.running })
        .then((r) => {
          if (r.deleted > 0) console.log(`[scheduler] pruned ${r.deleted} signals in ${r.slices} slices, ${(r.ms / 1000).toFixed(1)}s`);
        })
        .catch((err) => console.warn('[scheduler] prune failed:', err instanceof Error ? err.message : err))
        .finally(() => {
          if (this.running) this.schedulePrune(PRUNE_INTERVAL_MS);
        });
    }, delayMs);
    this.pruneTimer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.pruneTimer) clearTimeout(this.pruneTimer);
    this.timer = null;
    this.pruneTimer = null;
    this.spotUnsub?.();
    this.spotUnsub = null;
    try {
      this.episodes.flush();
    } catch (err) {
      console.warn('[scheduler] episode flush failed:', err instanceof Error ? err.message : err);
    }
    this.saveLasting(Date.now(), true);
  }

  /**
   * Re-price early when the realtime Olive spot jumps away from the price the
   * last cycle priced at (AMM quotes move with spot immediately; a ≥1% gap
   * makes the cycle's premiums materially stale). Rate-limited by cooldown;
   * runOnce's busy-guard prevents pile-ups.
   */
  private watchRealtime(): void {
    if (this.cfg.oliveRealtimeSpotTriggerPct <= 0) return;
    const trigger = this.cfg.oliveRealtimeSpotTriggerPct / 100;
    this.spotUnsub = this.olive.onSpot(({ asset, price }) => {
      if (this.busy) return;
      const anchor = this.lastCycleSpots.get(asset);
      if (anchor == null || anchor <= 0) return;
      const move = Math.abs(price - anchor) / anchor;
      const sinceCycle = Date.now() - (this.latest?.ts ?? 0);
      if (move < trigger) return;
      if (Date.now() - this.lastEarlyCycleMs < EARLY_CYCLE_COOLDOWN_MS || sinceCycle < 5_000) return;
      this.lastEarlyCycleMs = Date.now();
      console.log(
        `[scheduler] ${asset} moved ${(move * 100).toFixed(2)}% since last cycle (${anchor.toFixed(2)} → ${price.toFixed(2)}) — early re-price`,
      );
      void this.runOnce();
    });
  }

  private spotUnsub: (() => void) | null = null;
  private lastCycleSpots = new Map<string, number>();
  private lastEarlyCycleMs = 0;
  private lastFullPersistMs = 0;
  private lastInterestingPersistMs = 0;
  private lastBurstByPair = new Map<string, { sig: string; ts: number }>();

  async runOnce(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const t0 = Date.now();
    try {
      // Read beside the chains; waited for only before the first reading (3 s at most).
      const rate = this.usdtRate?.refresh();
      if (this.usdtRate?.latest() == null) await rate;
      const now = Date.now();
      // Per-underlying work runs concurrently: the Derive rate limiter still
      // serializes Derive calls, but Olive's Solana/Pyth/REST waits overlap
      // with Derive fetches instead of adding to the cycle's tail.
      const reading = this.quietLane.plan(this.cfg.underlyings, now, (u) => this.lastResults.has(u));
      const results = await Promise.all(
        this.cfg.underlyings.map(async (u) => {
          if (!reading.has(u)) return reuseResult(this.lastResults.get(u)!, now, this.staleQuoteMs());
          const quiet = this.quietLane.quiet([u], now).length > 0;
          const r = await this.processUnderlying(u, now, quiet).catch((err) => {
            console.error(`[scheduler] cycle for ${u} failed:`, err);
            return null;
          });
          if (r) {
            this.lastResults.set(u, r);
            this.quietLane.observe(u, underlyingActive(r.signals, r.parity), now);
          } else this.lastResults.delete(u);
          return r;
        }),
      );

      const allRows: MatchRow[] = [];
      const allSignals: Signal[] = [];
      const allParity: ParitySignal[] = [];
      const spots: Record<string, number | null> = {};
      const oliveCaveats = new Set<string>();
      // Routes beyond the payload's alternatives: watchers only, never the WS push or the database.
      const moreRoutes = new Map<string, PairAlternative[]>();
      for (const r of results) {
        if (!r) continue;
        allRows.push(...r.rows);
        for (const { moreRoutes: more, ...s } of r.signals) {
          if (more?.length) moreRoutes.set(s.pairKey, more);
          allSignals.push(s);
        }
        allParity.push(...r.parity);
        spots[r.underlying] = r.spot;
        for (const c of r.oliveCaveats) oliveCaveats.add(c);
      }

      const steps: Record<string, number> = { underlyings: Date.now() - t0 };
      const timed = <T>(name: string, fn: () => T): T => {
        const s = performance.now();
        try {
          return fn();
        } finally {
          steps[name] = Math.round((steps[name] ?? 0) + performance.now() - s);
        }
      };
      const health: VenueHealthSnapshot = {
        venues: {
          derive: this.derive.getHealth(),
          olive: this.olive.getHealth(),
          ...Object.fromEntries(this.extraVenues.map((v) => [v.venue, v.getHealth()])),
        },
        serverTime: Date.now(),
        pollIntervalMs: this.cfg.pollIntervalMs,
        lastCycleMs: now,
        lastCycleDurationMs: Date.now() - t0,
      };
      for (const [u, s] of Object.entries(spots)) {
        if (s != null) this.lastCycleSpots.set(u, s);
      }

      await yieldToEventLoop();
      try {
        // Persistence sampling: a full-chain cycle carries ~2.3k signals and
        // cycles run every ~15-20s — writing everything every cycle is ~9M
        // rows/day, far more than SQLite (or the history charts) need. Every
        // write is change-gated on the burst signature (0.2-vol chart
        // resolution + regime/flags/total): changed persist-worthy rows
        // (executable-direction opportunity/profitable with size —
        // isPersistWorthy) write at up to 1/min; changed non-worthy rows at
        // the 10-min sweep; UNCHANGED rows fall to 10-min (worthy) / 1-hour
        // (rest) staleness floors. Charts keep full resolution exactly where
        // the spread is moving and ≥1 point/hour everywhere else.
        const persistAll = now - this.lastFullPersistMs >= PERSIST_FULL_INTERVAL_MS;
        if (persistAll) this.lastFullPersistMs = now;
        const persistInteresting = persistAll || now - this.lastInterestingPersistMs >= PERSIST_INTERESTING_INTERVAL_MS;
        if (persistInteresting) this.lastInterestingPersistMs = now;
        const ivsByPair = new Map(
          allRows.map((r) => [
            r.pairKey,
            Object.fromEntries(Object.entries(r.legs).map(([v, leg]) => [v, leg?.quote?.iv ?? null])) as Partial<Record<Venue, number | null>>,
          ]),
        );
        const toRecord = (s: Signal) => ({
          ts: s.ts,
          pairKey: s.pairKey,
          underlying: s.underlying,
          spreadVols: s.ivSpreadVols,
          spreadBps: s.ivSpreadBps,
          deriveIv: ivsByPair.get(s.pairKey)?.derive ?? null,
          oliveIv: ivsByPair.get(s.pairKey)?.olive ?? null,
          ivs: ivsByPair.get(s.pairKey) ?? {},
          buyVenue: s.buyVenue,
          sellVenue: s.sellVenue,
          edgeUsdc: s.edgeUsdc,
          netAfterCapitalUsdc: s.netAfterCapitalUsdc,
          totalNetUsdc: s.totalNetUsdc,
          roiApyPct: s.roiApyPct,
          maxSize: s.maxExecutableSize,
          costsUsdc: s.costsUsdc,
          score: s.score,
          isOpportunity: s.isOpportunity,
          isProfitable: s.isProfitable,
          flags: s.flags.join(','),
        });
        const toPersist: Signal[] = [];
        for (const s of allSignals) {
          const worthy = isPersistWorthy(s);
          if (!persistInteresting && !persistAll) continue; // worthy rows are considered 1×/min
          if (!worthy && !persistAll) continue; // the rest only on the 10-min sweep
          // Opportunity-but-unprofitable rows (the LP-only/unprofitable mass
          // on SOL/BTC/ETH) are context, not trade candidates — half cadence.
          if (worthy && !s.isProfitable && now - (this.lastBurstByPair.get(s.pairKey)?.ts ?? 0) < 2 * PERSIST_INTERESTING_INTERVAL_MS) {
            continue;
          }
          const sig = burstSignature(s);
          const prev = this.lastBurstByPair.get(s.pairKey);
          if (prev && prev.sig === sig && now - prev.ts < (worthy ? PERSIST_FULL_INTERVAL_MS : PERSIST_HARD_FLOOR_MS)) {
            continue;
          }
          this.lastBurstByPair.set(s.pairKey, { sig, ts: now });
          toPersist.push(s);
        }
        if (persistAll) {
          // Expired pairs must not linger in the gate map forever.
          for (const [key, entry] of this.lastBurstByPair) {
            if (now - entry.ts > 2 * PERSIST_HARD_FLOOR_MS) this.lastBurstByPair.delete(key);
          }
        }
        timed('persist', () => this.storage.recordSignals(toPersist.map(toRecord)));
        timed('persist', () => this.storage.upsertHealth(Object.values(health.venues).filter((h): h is NonNullable<typeof h> => h != null)));
      } catch (err) {
        console.warn('[scheduler] persistence failed:', err instanceof Error ? err.message : err);
      }
      await yieldToEventLoop();
      try {
        timed('episodes', () => this.episodes.observe(allSignals, now, allParity, moreRoutes));
      } catch (err) {
        console.warn('[scheduler] episode tracking failed:', err instanceof Error ? err.message : err);
      }
      let lastingDue: ReturnType<LastingWatch['observe']> = [];
      try {
        lastingDue = timed('lasting', () => this.lasting.observe(allSignals, now, moreRoutes));
      } catch (err) {
        console.warn('[scheduler] lasting watch failed:', err instanceof Error ? err.message : err);
      }
      timed('lasting', () => this.saveLasting(now));
      await yieldToEventLoop();

      // payload = synchronous time only, summed over the slices (the yields between them excluded).
      let sliceStart = performance.now();
      let payloadMs = 0;
      this.fullRows = new Map(allRows.map((r) => [r.pairKey, r]));
      const liteRows = await toLiteRowsYielding(
        allRows,
        { fees: feeModels(this.feeConfig()), spots, now, staleQuoteMs: this.staleQuoteMs() },
        async () => {
          payloadMs += performance.now() - sliceStart;
          await yieldToEventLoop();
          sliceStart = performance.now();
        },
      );
      const payload: CyclePayload = {
        ts: Date.now(),
        durationMs: Date.now() - t0,
        rows: liteRows,
        signals: allSignals,
        parity: allParity,
        health,
        spots,
        realtime: this.olive.getRealtimeHealth(),
        oliveCaveats: [...oliveCaveats],
        config: {
          ivSpreadThresholdVols: this.cfg.ivSpreadThresholdVols,
          pollIntervalMs: this.cfg.pollIntervalMs,
          underlyings: this.cfg.underlyings,
          fees: {
            deriveTakerFeeBps: this.cfg.deriveTakerFeeBps,
            oliveFee: `min(${this.cfg.oliveFeeNotionalBps} bps notional, ${this.cfg.oliveFeePremiumPct}% premium)`,
            solanaFeeUsdc: this.cfg.solanaFeeUsdc,
            capitalBorrowRateApr: this.cfg.capitalBorrowRateApr,
            capitalFreeDays: this.cfg.capitalFreeDays,
            capitalBasis: this.cfg.capitalBasis,
            hypercallFeeBps: this.cfg.hypercallFeeBps,
          },
          usdtUsd: this.usdtRate?.latest() ?? null,
          volPinnedAt: this.olive.isVolLive() ? null : this.volPinnedAt,
        },
      };
      steps.payload = Math.round(payloadMs + performance.now() - sliceStart);
      this.latest = payload;
      timed('broadcast', () => this.emit('cycle', payload));
      this.lastCycleSteps = steps;
      await yieldToEventLoop();

      if (this.alerter) void this.alerter.process(allSignals, this.fullRows);
      if (this.alerter) void this.sendPriceAlerts(spots);
      if (this.alerter && this.cfg.lastingAlertsEnabled && lastingDue.length > 0) void this.sendLastingAlerts(lastingDue, now);
      if (this.listingWatch) {
        void this.listingWatch.observeCycle(allRows, now, this.staleQuoteMs(), feeModels(this.feeConfig())).catch((err) => {
          console.warn('[scheduler] listing watch failed:', err instanceof Error ? err.message : err);
        });
      }
    } finally {
      this.busy = false;
    }
  }

  /** One notice per incident (at most LASTING_MAX_PER_CYCLE a cycle); a run stays due until its notice is delivered. */
  private async sendLastingAlerts(due: ReturnType<LastingWatch['observe']>, now: number): Promise<void> {
    for (const g of groupIncidents(due).slice(0, LASTING_MAX_PER_CYCLE)) {
      if (await this.alerter!.notify(formatIncident(g, now))) this.lasting.markAlerted(g.runs.map((r) => r.key), now);
    }
  }

  private lastingSavedAt = 0;

  /** Saves the lasting lane's state when it changed, at most once a LASTING_SAVE_MS (always on stop). */
  private saveLasting(now: number, force = false): void {
    const file = this.cfg.lastingStateFile;
    if (!file || !this.lasting.dirty || (!force && now - this.lastingSavedAt < LASTING_SAVE_MS)) return;
    try {
      saveLastingState(file, this.lasting.toJSON(now));
      this.lastingSavedAt = now;
    } catch (err) {
      console.warn('[scheduler] lasting state save failed:', err instanceof Error ? err.message : err);
    }
  }

  /** Price-level notices for this cycle's spots; a level stays armed until a notice is delivered. */
  private async sendPriceAlerts(spots: Record<string, number | null>): Promise<void> {
    for (const hit of this.priceAlerts.due(spots)) {
      if (await this.alerter!.notify(formatPriceAlert(hit))) this.priceAlerts.markFired(hit.key);
    }
  }

  private staleQuoteMs(): number {
    return Math.max(60_000, this.cfg.pollIntervalMs * 3);
  }

  private feeConfig() {
    // ETH spot from the previous cycle; none yet → the fee model's high-side fallback.
    const ethUsd = this.latest?.spots?.ETH ?? null;
    return {
      deriveTakerFeeBps: this.cfg.deriveTakerFeeBps,
      oliveFeeNotionalBps: this.cfg.oliveFeeNotionalBps,
      oliveFeePremiumPct: this.cfg.oliveFeePremiumPct,
      solanaFeeUsdc: this.cfg.solanaFeeUsdc,
      callputExecutionFeeUsdc: ethUsd != null && ethUsd > 0 ? this.cfg.callputExecutionFeeEth * ethUsd : undefined,
      hypercallFeeBps: this.cfg.hypercallFeeBps,
    };
  }

  /** What pricing a leg outside the engine needs, as the last cycle had it (rfqFlips.ts). */
  pricing(): { fees: Partial<Record<Venue, VenueFeeModel>>; spots: Record<string, number | null>; staleQuoteMs: number } {
    return { fees: feeModels(this.feeConfig()), spots: this.latest?.spots ?? {}, staleQuoteMs: this.staleQuoteMs() };
  }

  private rfqCache: { ts: number; key: string; out: RfqCandidate[] }[] = [];

  /** Manual-RFQ candidates (rfqCandidates.ts, row 125) on the last cycle's rows: computed on request, cached per cycle. */
  rfqCandidates(underlying: string | null, size: number): { ts: number | null; candidates: RfqCandidate[] } {
    const ts = this.latest?.ts ?? null;
    if (ts == null) return { ts, candidates: [] };
    const key = `${underlying ?? '*'}|${size}`;
    this.rfqCache = this.rfqCache.filter((c) => c.ts === ts);
    const hit = this.rfqCache.find((c) => c.key === key);
    if (hit) return { ts, candidates: hit.out };
    const rows = [...this.fullRows.values()].filter((r) => underlying == null || r.underlying === underlying);
    const out = findRfqCandidates(rows, {
      fees: feeModels(this.feeConfig()),
      spots: this.latest?.spots ?? {},
      now: Date.now(),
      staleQuoteMs: this.staleQuoteMs(),
      capitalBorrowRateApr: this.cfg.capitalBorrowRateApr,
      capitalFreeDays: this.cfg.capitalFreeDays,
      capitalBasis: this.cfg.capitalBasis ?? 'margin',
      usdtUsd: this.usdtRate?.latest() ?? null,
      size,
    });
    this.rfqCache.push({ ts, key, out });
    if (this.rfqCache.length > 20) this.rfqCache.shift();
    return { ts, candidates: out };
  }

  private legIndex: { ts: number; byLeg: Map<string, string>; byVenue: Map<Venue, Set<string>> } | null = null;

  private legs(): { byLeg: Map<string, string>; byVenue: Map<Venue, Set<string>> } {
    const ts = this.latest?.ts ?? -1;
    if (this.legIndex?.ts === ts) return this.legIndex;
    const byLeg = new Map<string, string>();
    const byVenue = new Map<Venue, Set<string>>();
    for (const r of this.fullRows.values()) {
      for (const [v, leg] of Object.entries(r.legs) as [Venue, MatchRow['legs'][Venue]][]) {
        if (!leg?.instrumentId || leg.strikeOffset || leg.expiryOffsetDays) continue;
        byLeg.set(`${v}|${leg.instrumentId}`, r.pairKey);
        let set = byVenue.get(v);
        if (!set) byVenue.set(v, (set = new Set()));
        set.add(r.underlying);
      }
    }
    this.legIndex = { ts, byLeg, byVenue };
    return this.legIndex;
  }

  /** The contract a venue instrument was matched to in the last cycle (rfqPrints.ts). */
  pairKeyFor(venue: Venue, instrumentId: string): string | null {
    return this.legs().byLeg.get(`${venue}|${instrumentId}`) ?? null;
  }

  /** Underlyings with a leg on the venue in the last cycle. */
  venueUnderlyings(venue: Venue): string[] {
    return [...(this.legs().byVenue.get(venue) ?? [])];
  }

  /** Underlyings in the slow lane now (quietLane.ts) — /api/health `runtime.quietUnderlyings`. */
  quietUnderlyings(): string[] {
    return this.quietLane.quiet(this.cfg.underlyings, Date.now());
  }

  private async processUnderlying(underlying: string, now: number, quiet = false): Promise<UnderlyingResult> {
    const rows: MatchRow[] = [];
    const signals: Signal[] = [];
    const oliveCaveats: string[] = [];

    // Derive's tickers start as soon as its listing is in, not after every other venue's chain:
    // waiting on the slowest venue (Aevo/Hypercall, ~10 s) put that in front of Derive's whole pass.
    const deriveRead = this.derive
      .getInstruments(underlying)
      .catch((err) => {
        console.warn(`[scheduler] Derive instruments ${underlying} failed:`, err instanceof Error ? err.message : err);
        return [] as OptionInstrument[];
      })
      .then(async (instruments) => {
        const expiryDates = [...new Set(instruments.map((i) => i.expiryDate))].sort();
        const limited = this.cfg.deriveMaxExpiries > 0 ? expiryDates.slice(0, this.cfg.deriveMaxExpiries) : expiryDates;
        // All expiries at once: the adapter's shared rate limiter still paces Derive.
        // One-by-one per underlying, the deepest chains (ETH, HYPE) waited ~90 s behind
        // every other underlying's calls and their other venues' quotes went stale (row 98).
        const perExpiry = await Promise.all(
          limited.map((expiryDate) =>
            this.derive.getTickers(underlying, expiryDate).catch((err) => {
              console.warn(`[scheduler] Derive tickers ${underlying} ${expiryDate} failed:`, err instanceof Error ? err.message : err);
              return [] as OptionQuote[];
            }),
          ),
        );
        return { instruments, limited, perExpiry };
      });
    const [{ instruments, limited, perExpiry }, oliveState, extraChains, futures] = await Promise.all([
      deriveRead,
      this.olive.getMarketState(underlying).catch((err) => {
        console.warn(`[scheduler] Olive state ${underlying} failed:`, err instanceof Error ? err.message : err);
        return null;
      }),
      // A failing or slow extra venue only empties its own chain for this cycle.
      Promise.all(
        this.extraVenues.map(async (v) => {
          const getChain = v.getChain?.bind(v);
          // A venue slower than Derive's read uses its chain from the last cycle (≤ 2 polls old);
          // the read in flight lands for the next one (latestChains.ts).
          const chain = await (getChain
            ? this.venueChains.read(
                `${v.venue}|${underlying}`,
                () => withDeadline(getChain(underlying), this.cfg.venueChainTimeoutMs ?? 12_000, `${v.venue} chain ${underlying}`),
                deriveRead,
                // A slow-lane underlying was last read `quietPollEvery` cycles ago: that chain may stand in.
                this.cfg.pollIntervalMs * (quiet ? (this.cfg.quietPollEvery ?? 1) + 1 : 2),
              )
            : Promise.resolve(undefined)
          ).catch((err) => {
            console.warn(`[scheduler] ${v.venue} chain ${underlying} failed:`, err instanceof Error ? err.message : err);
            return null;
          });
          return { venue: v.venue, instruments: chain?.instruments ?? [], quotes: new Map((chain?.quotes ?? []).map((q) => [q.instrumentId, q])) };
        }),
      ),
      Promise.all(
        this.extraVenues.map((v) =>
          (v.getFutures?.(underlying) ?? Promise.resolve([] as FutureQuote[])).catch((err) => {
            console.warn(`[scheduler] ${v.venue} futures ${underlying} failed:`, err instanceof Error ? err.message : err);
            return [] as FutureQuote[];
          }),
        ),
      ).then((lists) => lists.flat()),
    ]);
    oliveCaveats.push(...(oliveState?.caveats ?? []));
    // Underlyings whose reads land together would otherwise match and price back to back in one
    // stretch (4.8 s with 33 underlyings locally, ~5.7 s health stalls on the VPS): one per turn.
    await yieldToEventLoop();
    // A venue the user cannot trade is shown for reference only: headline-blocking on every quote.
    for (const c of extraChains) {
      if (!this.cfg.referenceVenues.includes(c.venue)) continue;
      for (const q of c.quotes.values()) q.flags = [...new Set([...(q.flags ?? []), 'reference_venue'])];
    }
    if (instruments.length === 0 && extraChains.every((c) => c.instruments.length === 0)) {
      return { underlying, rows, signals, parity: [], spot: null, oliveCaveats };
    }

    const quotes = new Map<string, OptionQuote>();
    for (const qs of perExpiry) for (const q of qs) quotes.set(q.instrumentId, q);

    // Underlying spot: a venue index price (Derive first), else Olive's own feeds.
    let spot: number | null = null;
    for (const q of [...quotes.values(), ...extraChains.flatMap((c) => [...c.quotes.values()])]) {
      if (q.indexPrice != null) {
        spot = q.indexPrice;
        break;
      }
    }
    if (spot == null && oliveState?.spot != null) spot = oliveState.spot;

    // Olive spot: prefer a live reference. A stale on-chain oracle print
    // (keeper inactive) must never price the AMM leg against live Derive
    // quotes — a few % of spot mismatch fabricates huge false edges. When the
    // only Olive-native spot is stale, substitute Derive's index and flag it.
    if (oliveState && spot != null) {
      const usingStaleOracle = oliveState.caveats?.includes('spot_from_stale_onchain_oracle') ?? false;
      if (oliveState.spot == null || usingStaleOracle) {
        oliveState.spot = spot;
        oliveState.caveats = [
          ...new Set(
            (oliveState.caveats ?? [])
              .filter((c) => c !== 'spot_from_stale_onchain_oracle')
              .concat('spot_from_derive_index'),
          ),
        ];
        // The pre-substitution caveat was captured above — retract it here so
        // the UI banner reflects what is actually in effect.
        const idx = oliveCaveats.indexOf('spot_from_stale_onchain_oracle');
        if (idx >= 0) oliveCaveats.splice(idx, 1);
        oliveCaveats.push('spot_from_derive_index');
      }
    }

    // Wrapper markets (Olive SPYX for SPY, …): one token is not one share
    // (SPYX ≈ 1.0069 × SPY over 2026-10/11, row 94), so the hedge's strike K
    // is Olive's strike K·r on the token, r = token spot / hedge spot, and the
    // token option's price ÷ r is its cost per hedge unit.
    const wrapped = isOliveWrapper(this.cfg.oliveSymbolMap, underlying);
    const hedgeSpot = wrapped ? wrapperHedgeSpot(quotes, extraChains) : null;
    const wrapRatio = wrapped && hedgeSpot != null && oliveState?.spot != null ? oliveState.spot / hedgeSpot : null;

    const matched = matchChain({
      now,
      underlying,
      chains: [{ venue: 'derive', instruments: instruments.filter((i) => limited.includes(i.expiryDate)), quotes }, ...extraChains],
      synthesizers: [
        {
          venue: 'olive',
          maxTenorMs: this.cfg.oliveMaxTenorDays * 86_400_000,
          quote: (strike, expiryTs, kind) =>
            wrapped
              ? wrapperAmmQuote(wrapRatio, strike, (k) => this.olive.getAmmQuote(underlying, k, expiryTs, kind, now, oliveState))
              : this.olive.getAmmQuote(underlying, strike, expiryTs, kind, now, oliveState),
        },
      ],
      config: {
        expiryToleranceMs: this.cfg.matchExpiryToleranceDays * 86_400_000,
        maxStrikeRelDist: this.cfg.matchMaxStrikeRelDist,
      },
    });
    // Informational surface flags on each venue's own smile/term structure;
    // copies, since adapters may cache the quote objects.
    const matchedByKey = new Map(matched.map((r) => [r.pairKey, r]));
    for (const [pairKey, byVenue] of surfaceFlags(matched, now)) {
      const row = matchedByKey.get(pairKey);
      for (const [v, flags] of byVenue) {
        const leg = row?.legs[v];
        if (leg?.quote) leg.quote = { ...leg.quote, flags: [...(leg.quote.flags ?? []), ...flags] };
      }
    }
    rows.push(...matched);

    const signalCfg = {
          ivSpreadThresholdVols: this.cfg.ivSpreadThresholdVols,
          minBookSize: this.cfg.minBookSize,
          maxRelBookWidth: this.cfg.maxRelBookWidth,
          nearExpiryDays: this.cfg.nearExpiryDays,
          staleQuoteMs: this.staleQuoteMs(),
          ...this.feeConfig(),
          capitalBorrowRateApr: this.cfg.capitalBorrowRateApr,
          capitalFreeDays: this.cfg.capitalFreeDays,
          capitalBasis: this.cfg.capitalBasis,
          usdtUsd: this.usdtRate?.latest() ?? null,
          // Live pool capacity from the market file wins; config pins are the fallback.
          poolLiquidityUsdByAsset: (() => {
            const map = { ...this.cfg.olivePoolLiquidityUsd };
            const live = oliveState ? this.olive.getCachedLiquidity?.(underlying) : null;
            if (live != null) map[underlying] = live;
            return map;
          })(),
          // Per-custody free balances (calls: underlying, puts: USDC) — the
          // real per-kind caps; absent when the market file is unreachable.
          poolCustodyByAsset: (() => {
            const cap = oliveState ? this.olive.getCachedCapacity(underlying) : null;
            return cap ? { [underlying]: cap } : {};
          })(),
        };
    const spots = { [underlying]: spot };
    await yieldToEventLoop();
    let computed = await computeSignalsYielding(matched, signalCfg, now, spots, yieldToEventLoop);

    // Size top-up: venues whose chain read carries no sizes re-read only the
    // legs of pairs that net positive per contract, then those rows re-price.
    const enrichers = this.extraVenues.filter((v) => v.enrichQuotes);
    if (enrichers.length > 0) {
      const rowsByKey = new Map(matched.map((r) => [r.pairKey, r]));
      const touched = new Set<string>();
      for (const v of enrichers) {
        const candidates = computed
          .flatMap((s) => [s, ...(s.alternatives ?? []), ...(s.moreRoutes ?? [])].map((p) => ({ s, p })))
          .filter(({ p }) => (p.buyVenue === v.venue || p.sellVenue === v.venue) && (p.netAfterCapitalUsdc ?? 0) > 0)
          // Only pairs a size could matter for: two-leg executable, no blocking flag besides the
          // reference one — and thin_book, which a missing size itself causes (size null counts as 0);
          // after the top-up the re-priced row keeps thin_book only if the book really is thin.
          .filter(({ p }) => !p.flags.includes('direction_limited'))
          .filter(({ p }) => !p.flags.some((fl) => fl !== 'reference_venue' && fl !== 'thin_book' && HEADLINE_BLOCKING_FLAGS.has(fl)))
          .sort((a, b) => (b.p.netAfterCapitalUsdc ?? 0) - (a.p.netAfterCapitalUsdc ?? 0));
        const quotes = [...new Set(candidates.map(({ s }) => s.pairKey))]
          .map((k) => rowsByKey.get(k)?.legs[v.venue]?.quote)
          .filter((q): q is OptionQuote => q != null && q.bidSize == null && q.askSize == null);
        if (quotes.length === 0) continue;
        const enriched = await v.enrichQuotes!(quotes).catch(() => quotes);
        const byId = new Map(enriched.map((q) => [q.instrumentId, q]));
        for (const row of matched) {
          const leg = row.legs[v.venue];
          const q = leg?.quote ? byId.get(leg.quote.instrumentId) : undefined;
          if (leg && q && q !== leg.quote) {
            leg.quote = q;
            touched.add(row.pairKey);
          }
        }
      }
      if (touched.size > 0) {
        const repriced = new Map(computeSignals(matched.filter((r) => touched.has(r.pairKey)), signalCfg, now, spots).map((s) => [s.pairKey, s]));
        computed = computed.flatMap((s) => (touched.has(s.pairKey) ? (repriced.has(s.pairKey) ? [repriced.get(s.pairKey)!] : []) : [s]));
      }
    }
    signals.push(...underlyingFlags(computed, underlying, now, this.cfg));

    // Parity: only where a venue publishes dated futures to hedge with.
    const parity = futures.length > 0
      ? computeParity(matched, futures, {
          fees: feeModels(this.feeConfig()),
          spot,
          now,
          staleQuoteMs: this.staleQuoteMs(),
          capitalBorrowRateApr: this.cfg.capitalBorrowRateApr,
          capitalFreeDays: this.cfg.capitalFreeDays,
          nearExpiryDays: this.cfg.nearExpiryDays,
          referenceVenues: this.cfg.referenceVenues,
          usdtUsd: this.usdtRate?.latest() ?? null,
        })
      : [];
    return { underlying, rows, signals, parity, spot, oliveCaveats };
  }

  /** Chart payload: Derive quote smile + SVI curve vs Olive flat model vol. */
  async getSurface(underlying: string, expiryDate?: string): Promise<SurfacePayload> {
    const payload: SurfacePayload = {
      underlying,
      expiryDate: expiryDate ?? null,
      deriveQuotes: [],
      deriveSvi: [],
      oliveModelVol: null,
      oliveSpot: null,
      oliveBounds: null,
    };
    const rows = this.latest?.rows.filter((r) => r.underlying === underlying) ?? [];
    const expDate = expiryDate ?? rows[0]?.expiryDate ?? null;
    payload.expiryDate = expDate;
    for (const row of rows) {
      if (row.expiryDate !== expDate) continue;
      payload.deriveQuotes.push({
        strike: row.strike,
        kind: row.kind,
        iv: row.venues.derive?.iv ?? null,
        bid: row.venues.derive?.bid ?? null,
        ask: row.venues.derive?.ask ?? null,
      });
    }
    try {
      const slices = await this.derive.getSVISlices(underlying);
      const slice =
        slices.find((s) => new Date(s.expiryTs).toISOString().slice(0, 10).replace(/-/g, '') === expDate) ??
        slices[0];
      if (slice) {
        payload.deriveSvi = sampleSviSlice(slice).map((p) => ({ strike: p.strike, iv: p.iv }));
      }
    } catch {
      // SVI is decorative for the chart; quotes may suffice
    }
    const state = await this.olive.getMarketState(underlying).catch(() => null);
    payload.oliveModelVol = state?.modelVol ?? null;
    // Prefer the spot the current cycle actually used for synthesis so the
    // chart's reference line can't diverge from it via state-cache expiry.
    payload.oliveSpot = this.latest?.spots[underlying] ?? state?.spot ?? null;
    if (payload.expiryDate) {
      const ts = Date.UTC(
        Number(payload.expiryDate.slice(0, 4)),
        Number(payload.expiryDate.slice(4, 6)) - 1,
        Number(payload.expiryDate.slice(6, 8)),
        8,
      );
      payload.oliveBounds = this.olive.getBounds(underlying, ts);
    }
    return payload;
  }
}

/** A wrapper ratio outside this band means a mismatched feed (split, wrong asset), not a basis. */
export const WRAPPER_RATIO_BAND = { min: 0.95, max: 1.05 } as const;

/** The hedge instrument's spot: the first non-Olive venue index price (Derive first, as for `spot`). */
export function wrapperHedgeSpot(deriveQuotes: Map<string, OptionQuote>, extraChains: Array<{ quotes: Map<string, OptionQuote> }>): number | null {
  for (const q of [...deriveQuotes.values(), ...extraChains.flatMap((c) => [...c.quotes.values()])]) {
    if (q.venue !== 'olive' && q.indexPrice != null && q.indexPrice > 0) return q.indexPrice;
  }
  return null;
}

/**
 * Olive leg for a wrapper market at the hedge's strike K: quoted on the token
 * at K·r (rounded to a cent — the strike to enter on Olive, in the instrument
 * id), then priced per hedge unit (mark, spot, forward ÷ r_eff, IV unchanged).
 * Black-Scholes is homogeneous in (S, K), so this equals Olive's model at the
 * hedge's own spot and strike. No ratio, or one outside WRAPPER_RATIO_BAND →
 * no Olive leg.
 */
export function wrapperAmmQuote(
  ratio: number | null,
  strike: number,
  quoteAt: (tokenStrike: number) => AmmQuoteResult,
): AmmQuoteResult {
  if (ratio == null) return { rejected: 'wrapper_ratio_unknown' };
  if (!(ratio >= WRAPPER_RATIO_BAND.min && ratio <= WRAPPER_RATIO_BAND.max)) return { rejected: 'wrapper_ratio_out_of_band' };
  const tokenStrike = Math.round(strike * ratio * 100) / 100;
  const res = quoteAt(tokenStrike);
  if (!('quote' in res)) return res;
  const r = tokenStrike / strike;
  const q = res.quote;
  const div = (v: number | null | undefined) => (v == null ? (v as null | undefined) : v / r);
  return {
    quote: {
      ...q,
      bid: div(q.bid) ?? null,
      ask: div(q.ask) ?? null,
      mark: div(q.mark) ?? null,
      indexPrice: div(q.indexPrice),
      forward: div(q.forward),
    },
  };
}

/**
 * An underlying in the symbol map trades on Olive as a different instrument (a token of the hedge's stock or
 * gold) — also when the name is the same: Olive's SKHY prices off Pyth's Crypto.SKHY token (row 129).
 */
export function isOliveWrapper(map: Record<string, string> | undefined, underlying: string): boolean {
  return map?.[underlying] != null;
}

/**
 * Per-underlying headline blocks: outside the NYSE session, a stock pair with a
 * venue that trades stocks only in the session (market_closed, VENUE_SPECS
 * stockHours, row 107), and Olive legs whose Olive market is a different
 * instrument from the hedge's (wrapper_basis: TSLAX vs TSLA, PAXG vs XAUT).
 */
export function underlyingFlags(
  signals: Signal[],
  underlying: string,
  now: number,
  cfg: Pick<AppConfig, 'stockUnderlyings' | 'oliveSymbolMap'>,
): Signal[] {
  const outside = (cfg.stockUnderlyings ?? []).includes(underlying) && !isUsEquitySessionOpen(now);
  const wrapped = isOliveWrapper(cfg.oliveSymbolMap, underlying);
  if (!outside && !wrapped) return signals;
  const closed = (p: { buyVenue: string | null; sellVenue: string | null }) =>
    outside && (p.buyVenue == null || p.sellVenue == null || [p.buyVenue, p.sellVenue].some((v) => VENUE_SPECS[v as Venue]?.stockHours !== 'always'));
  const add = <T extends { flags: string[]; buyVenue: string | null; sellVenue: string | null }>(p: T): T => {
    const extra = [...(closed(p) ? ['market_closed'] : []), ...(wrapped && (p.buyVenue === 'olive' || p.sellVenue === 'olive') ? ['wrapper_basis'] : [])];
    return extra.length ? { ...p, flags: [...new Set([...p.flags, ...extra])] } : p;
  };
  return signals.map((s) => ({ ...add(s), alternatives: s.alternatives?.map(add), moreRoutes: s.moreRoutes?.map(add) }));
}
