import { HEADLINE_BLOCKING_FLAGS, honestTotalNetUsdc, type ParitySignal, type Signal, type Venue } from '@options-arb/shared';
import { yieldToEventLoop } from './util';
import type { EpisodeCursor, EpisodeRecord, EpisodeSummaryRow, EpisodeTier, Storage } from './storage';

/** The fields a tier decision needs — present on both a Signal and its alternatives. */
interface PairResult {
  buyVenue: Venue | null;
  sellVenue: Venue | null;
  netAfterCapitalUsdc: number | null;
  totalNetUsdc: number | null;
  honestTotalNetUsdc: number | null;
  maxExecutableSize: number | null;
  flags: string[];
}

/**
 * Which kind of gap a venue pair shows this cycle, or null for none.
 *  - headline: what the KPI counts (honest clip total > 0, clean, two-leg executable).
 *  - reference: would be headline but a leg is on a reference-only venue.
 *  - quote_only: quoted clip total > 0 on clean books, but the fill model
 *    prices the clip at ≤ 0 (the quoted gap a trade erases).
 */
export function classifyPair(p: PairResult): EpisodeTier | null {
  if (p.buyVenue == null || p.sellVenue == null || p.flags.includes('direction_limited')) return null;
  if (p.netAfterCapitalUsdc == null || p.netAfterCapitalUsdc <= 0) return null;
  if (p.totalNetUsdc == null || p.totalNetUsdc <= 0) return null;
  if (p.flags.some((f) => f !== 'reference_venue' && HEADLINE_BLOCKING_FLAGS.has(f))) return null;
  const reference = p.flags.includes('reference_venue');
  if (p.honestTotalNetUsdc != null && p.honestTotalNetUsdc > 0) return reference ? 'reference' : 'headline';
  return reference ? null : 'quote_only';
}

function pairsOf(s: Signal, more: PairResult[] = []): PairResult[] {
  return [
    { ...s, honestTotalNetUsdc: honestTotalNetUsdc(s) },
    ...(s.alternatives ?? []),
    ...more,
  ];
}

/** Whether an underlying's cycle result shows any gap the episode tracker would record (quiet lane, row 123). */
export function underlyingActive(signals: Signal[], parity: ParitySignal[]): boolean {
  if (signals.some((s) => pairsOf(s, s.moreRoutes).some((p) => classifyPair(p) != null))) return true;
  return parity.some((p) => p.netPerUnitUsdc > 0 && !p.flags.some((f) => HEADLINE_BLOCKING_FLAGS.has(f) && f !== 'reference_venue'));
}

interface OpenEpisode extends EpisodeRecord {
  seenCycle: number;
}

/**
 * Tracks how long each venue-pair gap lasts at cycle resolution. Persisted
 * signal history is change-gated (not a uniform sample) and lacks expected
 * totals, so durations can only be measured live. An episode closes on the
 * first cycle the gap is absent and is written once, on close.
 */
export class EpisodeTracker {
  private open = new Map<string, OpenEpisode>();
  private cycle = 0;

  constructor(private readonly storage: Pick<Storage, 'recordEpisodes'>) {}

  /** `moreRoutes`: each contract's routes beyond its alternatives (row 111), keyed by pairKey. */
  observe(signals: Signal[], ts: number, parity: ParitySignal[] = [], moreRoutes?: ReadonlyMap<string, PairResult[]>): void {
    this.cycle++;
    for (const s of signals) {
      for (const p of pairsOf(s, moreRoutes?.get(s.pairKey))) {
        const tier = classifyPair(p);
        if (!tier) continue;
        this.see(`${s.pairKey}|${p.buyVenue}|${p.sellVenue}|${tier}`, ts, {
          pairKey: s.pairKey, underlying: s.underlying, buyVenue: p.buyVenue!, sellVenue: p.sellVenue!, tier,
          honest: p.honestTotalNetUsdc ?? 0, quoted: p.totalNetUsdc ?? 0, size: p.maxExecutableSize,
        });
      }
    }
    // Parity gaps are measured PER CONTRACT (the hedge future's size is not read).
    for (const p of parity) {
      if (!(p.netPerUnitUsdc > 0) || p.flags.some((f) => HEADLINE_BLOCKING_FLAGS.has(f) && f !== 'reference_venue')) continue;
      const [buyVenue, sellVenue] = p.strategy === 'conversion' ? [p.callVenue, p.putVenue] : [p.putVenue, p.callVenue];
      this.see(`${p.key}|${buyVenue}|${sellVenue}|parity`, ts, {
        pairKey: p.key, underlying: p.underlying, buyVenue, sellVenue, tier: 'parity',
        honest: p.netPerUnitUsdc, quoted: p.netPerUnitUsdc, size: p.size,
      });
    }
    const closed: EpisodeRecord[] = [];
    for (const [key, e] of this.open) {
      if (e.seenCycle === this.cycle) continue;
      this.open.delete(key);
      closed.push(strip(e));
    }
    if (closed.length > 0) this.storage.recordEpisodes(closed);
  }

  private see(
    key: string,
    ts: number,
    o: { pairKey: string; underlying: string; buyVenue: Venue; sellVenue: Venue; tier: EpisodeTier; honest: number; quoted: number; size: number | null },
  ): void {
    const e = this.open.get(key);
    if (e) {
      e.endTs = ts;
      e.cycles++;
      e.seenCycle = this.cycle;
      if (o.honest > e.peakHonestUsdc) {
        e.peakHonestUsdc = o.honest;
        e.peakQuotedUsdc = o.quoted;
        e.peakSize = o.size;
      }
      return;
    }
    this.open.set(key, {
      pairKey: o.pairKey,
      underlying: o.underlying,
      buyVenue: o.buyVenue,
      sellVenue: o.sellVenue,
      tier: o.tier,
      startTs: ts,
      endTs: ts,
      peakHonestUsdc: o.honest,
      peakQuotedUsdc: o.quoted,
      peakSize: o.size,
      cycles: 1,
      seenCycle: this.cycle,
    });
  }

  /** Close everything still open (shutdown) — an episode cut short is still evidence. */
  flush(): void {
    const all = [...this.open.values()].map(strip);
    this.open.clear();
    if (all.length > 0) this.storage.recordEpisodes(all);
  }

  /** Episodes still running (not yet written) — included in summaries so a live gap is not invisible. */
  snapshotOpen(): EpisodeRecord[] {
    return [...this.open.values()].map(strip);
  }
}

function strip({ seenCycle: _seen, ...rest }: OpenEpisode): EpisodeRecord {
  return rest;
}

/** k-th smallest of a histogram {value -> count} with the same index rule as indexing a sorted array. */
function histQuantile(hist: Map<number, number>, n: number, q: number): number {
  if (n === 0) return 0;
  let k = Math.min(n - 1, Math.floor(q * n));
  for (const v of [...hist.keys()].sort((a, b) => a - b)) {
    const m = hist.get(v)!;
    if (k < m) return v;
    k -= m;
  }
  return 0;
}

/** A gap lasting at least this long, peaking at least this high (honest USDC), is one a person could act on. */
export const SUSTAINED_MIN_MS = 10 * 60_000;
export const SUSTAINED_MIN_USDC = 5;

/**
 * Two episodes of one contract this close are the same gap flickering across the threshold (about two
 * missed cycles at the configured interval, never under 90 s: real cycles run longer than the interval).
 */
export function flickerGapMs(pollIntervalMs: number): number {
  return Math.max(90_000, 3 * pollIntervalMs);
}

interface Flicker {
  start: number;
  end: number;
  peak: number;
}

const isSustained = (f: Flicker) => f.end - f.start >= SUSTAINED_MIN_MS && f.peak >= SUSTAINED_MIN_USDC;

interface GroupAcc {
  first: EpisodeRecord;
  count: number;
  cycleHist: Map<number, number>;
  maxCycles: number;
  best: EpisodeRecord;
  windows: number;
  windowPeakSum: number;
  windowPeak: number;
  windowEnd: number;
  /** Per contract: the flicker-merged episode currently being extended. */
  contracts: Map<string, Flicker>;
  merged: number;
  sustained: number;
}

/**
 * Per (tier, underlying, venue pair): how often a gap appeared, how long it lasted (cycles), what it peaked at.
 *
 * Streaming: folds one episode at a time into running totals, so memory is bounded by the number of
 * routes, not episodes (the table gains ~65k rows/day; materializing a week of them crashed the 256 MB
 * heap). Episodes must arrive in ascending startTs order.
 *
 * Episodes of one route that overlap in time (or follow on the next cycle, within joinGapMs) are one
 * window: they share pools and books, so taking one clip closes the rest. Σ = best peak per window — not
 * a sum over contracts. Ties for `best` go to the earliest start.
 *
 * A gap that flickers across the threshold is stored as many episodes (one contract opened 4,345 in a
 * week; 40% last a single cycle), so `count` inflates the number of opportunities. Alongside it:
 * `mergedCount` joins episodes of one contract separated by at most flickerGapMs (peak taken across them),
 * `oneCycleCount` is how many lasted a single cycle, and `sustainedCount` is merged episodes that lasted
 * SUSTAINED_MIN_MS with a peak of at least SUSTAINED_MIN_USDC — the slice a person could act on.
 * Memory stays bounded by routes × contracts, not episodes.
 */
export class EpisodeSummarizer {
  private readonly groups = new Map<string, GroupAcc>();

  constructor(
    private readonly joinGapMs = 0,
    private readonly flickerGapMs = 0,
  ) {}

  add(e: EpisodeRecord): void {
    const k = `${e.tier}|${e.underlying}|${e.buyVenue}|${e.sellVenue}`;
    let g = this.groups.get(k);
    if (!g) {
      g = {
        first: e, count: 0, cycleHist: new Map(), maxCycles: 0, best: e, windows: 0, windowPeakSum: 0, windowPeak: 0,
        windowEnd: -Infinity, contracts: new Map(), merged: 0, sustained: 0,
      };
      this.groups.set(k, g);
    }
    const f = g.contracts.get(e.pairKey);
    if (f && e.startTs <= f.end + this.flickerGapMs) {
      f.end = Math.max(f.end, e.endTs);
      f.peak = Math.max(f.peak, e.peakHonestUsdc);
    } else {
      if (f) {
        g.merged++;
        if (isSustained(f)) g.sustained++;
      }
      g.contracts.set(e.pairKey, { start: e.startTs, end: e.endTs, peak: e.peakHonestUsdc });
    }
    g.count++;
    g.cycleHist.set(e.cycles, (g.cycleHist.get(e.cycles) ?? 0) + 1);
    if (e.cycles > g.maxCycles) g.maxCycles = e.cycles;
    if (e.peakHonestUsdc > g.best.peakHonestUsdc) g.best = e;
    if (e.startTs > g.windowEnd + this.joinGapMs) {
      g.windowPeakSum += g.windowPeak;
      g.windows++;
      g.windowPeak = 0;
    }
    g.windowPeak = Math.max(g.windowPeak, e.peakHonestUsdc);
    g.windowEnd = Math.max(g.windowEnd, e.endTs);
  }

  rows(): EpisodeSummaryRow[] {
    const out: EpisodeSummaryRow[] = [];
    for (const g of this.groups.values()) {
      let sustained = g.sustained;
      for (const f of g.contracts.values()) if (isSustained(f)) sustained++;
      out.push({
        tier: g.first.tier,
        underlying: g.first.underlying,
        buyVenue: g.first.buyVenue,
        sellVenue: g.first.sellVenue,
        count: g.count,
        oneCycleCount: g.cycleHist.get(1) ?? 0,
        mergedCount: g.merged + g.contracts.size,
        sustainedCount: sustained,
        medianCycles: histQuantile(g.cycleHist, g.count, 0.5),
        p90Cycles: histQuantile(g.cycleHist, g.count, 0.9),
        maxCycles: g.maxCycles,
        windows: g.windows,
        sumWindowPeakUsdc: Math.round((g.windowPeakSum + g.windowPeak) * 100) / 100,
        best: g.best,
      });
    }
    const tierOrder: Record<EpisodeTier, number> = { headline: 0, parity: 1, reference: 2, quote_only: 3 };
    return out.sort((a, b) => tierOrder[a.tier] - tierOrder[b.tier] || b.count - a.count);
  }
}

/** Summary over an in-memory list (tests, small windows). Sorts by start; see EpisodeSummarizer. */
export function summarizeEpisodes(episodes: EpisodeRecord[], joinGapMs = 0, flickerGap = 0): EpisodeSummaryRow[] {
  const s = new EpisodeSummarizer(joinGapMs, flickerGap);
  for (const e of [...episodes].sort((a, b) => a.startTs - b.startTs)) s.add(e);
  return s.rows();
}

/** Identity of an episode across the open snapshot and the table (an open one is written when it closes). */
function episodeKey(e: EpisodeRecord): string {
  return `${e.pairKey}|${e.tier}|${e.buyVenue}|${e.sellVenue}|${e.startTs}`;
}


/**
 * Summary over the stored episodes without materializing them or monopolizing the event loop: reads
 * one page at a time (storage.readEpisodeBatch, ascending start) and hands control back between pages.
 * One synchronous pass over a week of episodes froze the 2-vCPU server for 7.5 s (14 s for 90 days),
 * past the watchdog's 10 s health timeout.
 *
 * The still-open episodes are merged in by start time (stored first on ties). An open episode that
 * closes mid-pass is written to the table and would be read again: skipped by its key, since the open
 * snapshot already carries it.
 */
export async function summarizeStoredEpisodes(
  storage: Pick<Storage, 'readEpisodeBatch'>,
  sinceTs: number,
  open: EpisodeRecord[],
  joinGapMs = 0,
  batchSize = 3_000,
  yieldFn: () => Promise<void> = yieldToEventLoop,
  flickerGap = 0,
): Promise<EpisodeSummaryRow[]> {
  const s = new EpisodeSummarizer(joinGapMs, flickerGap);
  const pending = [...open].sort((a, b) => a.startTs - b.startTs);
  const openKeys = new Set(open.map(episodeKey));
  let i = 0;
  let cursor: EpisodeCursor | null = null;
  for (;;) {
    const page = storage.readEpisodeBatch(sinceTs, cursor, batchSize);
    for (const e of page.rows) {
      if (openKeys.size > 0 && openKeys.has(episodeKey(e))) continue;
      while (i < pending.length && pending[i]!.startTs < e.startTs) s.add(pending[i++]!);
      s.add(e);
    }
    if (!page.next) break;
    cursor = page.next;
    await yieldFn();
  }
  while (i < pending.length) s.add(pending[i++]!);
  return s.rows();
}
