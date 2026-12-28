import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { VENUE_SPECS, closingRiskUsdc, honestClipSize, honestTotalNetUsdc, orderFeesUsdc, payPerThousand, type PairAlternative, type Signal, type Venue } from '@options-arb/shared';
import { classifyPair } from './episodes';

/**
 * Lasting-gap lane (row 110): a notice when a headline-tier gap has stayed open, not when it flashes.
 * Most gaps live one cycle (7-day box summary, 2026-12-15: ETH OKX → Hypercall 1,363 flicker-merged gaps,
 * 3 lasting 10+ min at $5+). The ones the owner traded or wanted lasted: a Hypercall maker bidding over
 * Derive for days, a one-off Derive maker, Gate's options index stuck ~1% low for ~30 min, Olive's
 * AMM vol. Each contract × venue pair is a run that survives absences up to `joinMs` (the episode
 * summary's flicker join); it alerts once when it has lasted `minMs` and peaked at `minUsdc` (honest
 * total). Runs are labelled by what the flags say caused them.
 *
 * What posts is ranked by return, not size: BTC OKX → Hypercall gaps of ~$50 paid 0.11% on the capital they
 * tie up, a $14 ZEC gap 1.7% (box, 2026-12-23..25). A run posts only while it pays `minPer1000Usdc` on $1,000
 * and is worth `minNowUsdc` on this cycle — a gap that has faded since its peak waits — and the tab also lists
 * the small gaps that pay that much. One notice per event (`eventKey`: one venue off in one direction on one
 * underlying) per `realertMs`, sooner only for a run paying twice the best one already sent.
 *
 * A route that keeps coming back (one RFQ maker requoting: BTC Jan-8 34000P OKX → Hypercall ran 7 times in
 * ~2 h on 2026-12-16, 104 s to 19 min apart) posts again only after `realertMs`; every run still shows on the
 * tab, numbered by how many qualifying runs that route had in the last 24 h. State is saved to DATA_DIR so a
 * deploy neither forgets the day's runs nor re-alerts a route it just posted.
 *
 * Maker gaps are the lane's bulk (39 BTC OKX → Hypercall maker runs qualified in 24 h on 2026-12-22) and a maker
 * reprices once filled, so a `maker_quote` run qualifies after `makerMinMs` (2 min). Any run peaking at
 * `instantUsdc` qualifies once seen on a second cycle — two cycles, so a one-cycle flash never posts.
 */
export type IncidentKind = 'index_drift' | 'olive_iv' | 'maker_quote' | 'book_outlier' | 'book_gap';

const INCIDENT_NOTE: Record<IncidentKind, string> = {
  index_drift: "a leg's venue index is >0.5% off the other venues' — the gap closes when that index catches up",
  olive_iv: "Olive's AMM vol against a listed book",
  maker_quote: "one RFQ maker's quote — check it live, makers reprice after fills",
  book_outlier: 'a book quote far from its own mark — check it is still there',
  book_gap: 'cross-venue order books',
};

interface PairLike {
  buyVenue: Venue | null;
  sellVenue: Venue | null;
  flags: string[];
}

export function incidentKind(p: PairLike): IncidentKind {
  if (p.flags.includes('index_drift')) return 'index_drift';
  if (p.buyVenue === 'olive' || p.sellVenue === 'olive') return 'olive_iv';
  if (p.flags.includes('single_maker')) return 'maker_quote';
  if (p.flags.includes('price_distortion')) return 'book_outlier';
  return 'book_gap';
}

export interface LastingRun {
  key: string;
  pairKey: string;
  underlying: string;
  buyVenue: Venue;
  sellVenue: Venue;
  kind: IncidentKind;
  startTs: number;
  lastSeenTs: number;
  peakHonestUsdc: number;
  /** This cycle's (or the last seen) values. */
  honestUsdc: number;
  netPerContractUsdc: number | null;
  size: number | null;
  /** Capital tied up per contract and the annualized return on it (absent in runs saved before they existed). */
  capitalPerContractUsdc?: number | null;
  roiApyPct?: number | null;
  /** The clip's fixed order fees, and the size and capital at the peak: what the dashboard needs to scale a run to the owner's cash. */
  orderFeesUsdc?: number;
  peakSize?: number | null;
  peakCapitalPerContractUsdc?: number | null;
  /** ~1σ the two legs can pay apart at expiry, per contract; null when the venues settle alike (closingRiskUsdc). */
  closingRiskUsdc?: number | null;
  expiryTs?: number;
  /** Best pay per $1,000 seen while the clip was worth `minNowUsdc`. */
  bestPer1000Usdc?: number;
  /** Posted, or held back because its route was posted within `realertMs`. */
  alerted: boolean;
  /** Qualifying runs on this route in the last 24 h, this one included (0 until it qualifies). */
  recurrence: number;
}

export interface LastingConfig {
  minMs: number;
  minUsdc: number;
  joinMs: number;
  /** A route alerted this recently is not alerted again by a new run (default 60 min). */
  realertMs?: number;
  /** RFQ maker runs (`maker_quote`) qualify after this instead of `minMs`: makers get filled and reprice in minutes. */
  makerMinMs?: number;
  /** A run peaking at this honest total qualifies once seen on two cycles, whatever its age (0 = off). */
  instantUsdc?: number;
  /** A run posts only while it pays this on $1,000 of capital (0 = off: peak totals alone decide)… */
  minPer1000Usdc?: number;
  /** …and its clip is worth this now. */
  minNowUsdc?: number;
}

/** What the run pays now on $1,000 of capital, or on the whole clip when it needs less; null = capital unknown. */
export function runPer1000(r: Pick<LastingRun, 'size' | 'honestUsdc' | 'capitalPerContractUsdc' | 'orderFeesUsdc'>): number | null {
  return payPerThousand({ size: r.size, totalUsdc: r.honestUsdc, capitalPerContractUsdc: r.capitalPerContractUsdc, orderFeesUsdc: r.orderFeesUsdc });
}

/** The venue whose own price sets the event: Hypercall's one RFQ maker, else Olive's AMM; null = two order books. */
function offVenue(r: Pick<LastingRun, 'buyVenue' | 'sellVenue'>): { venue: Venue; side: 'buy' | 'sell' } | null {
  for (const venue of ['hypercall', 'olive'] as const) {
    if (r.sellVenue === venue) return { venue, side: 'sell' };
    if (r.buyVenue === venue) return { venue, side: 'buy' };
  }
  return null;
}

export function eventKey(r: Pick<LastingRun, 'underlying' | 'buyVenue' | 'sellVenue'>): string {
  const off = offVenue(r);
  return off ? `${r.underlying}|${off.side}|${off.venue}` : `${r.underlying}|${r.buyVenue}|${r.sellVenue}`;
}

export interface LastingSnapshot {
  thresholds: LastingConfig;
  /** Runs open now that have lasted minMs at minUsdc, longest first. */
  open: LastingRun[];
  /** Qualified runs that ended in the last 24 h, latest first. */
  ended: Array<LastingRun & { endedTs: number }>;
}

const ENDED_KEEP_MS = 24 * 3600_000;
const ENDED_MAX = 500;
export const DEFAULT_REALERT_MS = 60 * 60_000;

interface RouteHistory {
  lastAlertTs: number | null;
  /** Start times of this route's qualifying runs in the last 24 h. */
  qualifiedStarts: number[];
}

interface EventHistory {
  lastAlertTs: number;
  /** Best pay per $1,000 sent for the event within `realertMs`. */
  bestPer1000Usdc: number | null;
}

/** A second notice for an event within `realertMs` needs a run paying this many times the best one sent. */
const EVENT_OUTPAY = 2;

/** What `toJSON` saves and `restore` reads (DATA_DIR/lasting.json). */
export interface LastingState {
  v: 1;
  runs: LastingRun[];
  ended: Array<LastingRun & { endedTs: number }>;
  history: Array<[string, RouteHistory]>;
  /** Absent in files saved before events existed. */
  events?: Array<[string, EventHistory]>;
}

export class LastingWatch {
  private runs = new Map<string, LastingRun>();
  private ended: Array<LastingRun & { endedTs: number }> = [];
  private history = new Map<string, RouteHistory>();
  private events = new Map<string, EventHistory>();
  /** Something worth saving changed since the last `toJSON`. */
  dirty = false;

  constructor(readonly cfg: LastingConfig) {}

  private get realertMs(): number {
    return this.cfg.realertMs ?? DEFAULT_REALERT_MS;
  }

  private get minPer1000(): number {
    return this.cfg.minPer1000Usdc ?? 0;
  }

  private qualifies(r: LastingRun): boolean {
    const paysEnough = this.minPer1000 > 0 && (r.bestPer1000Usdc ?? 0) >= this.minPer1000;
    if (r.peakHonestUsdc < this.cfg.minUsdc && !paysEnough) return false;
    const age = r.lastSeenTs - r.startTs;
    const instant = this.cfg.instantUsdc ?? 0;
    if (instant > 0 && r.peakHonestUsdc >= instant && age > 0) return true;
    return age >= (r.kind === 'maker_quote' ? Math.min(this.cfg.makerMinMs ?? this.cfg.minMs, this.cfg.minMs) : this.cfg.minMs);
  }

  /** Worth a notice on this cycle's values; unknown capital falls back to the total alone. */
  private worthPosting(r: LastingRun): boolean {
    if (this.minPer1000 <= 0) return true;
    const pays = runPer1000(r);
    return pays != null ? pays >= this.minPer1000 && r.honestUsdc >= (this.cfg.minNowUsdc ?? 0) : r.honestUsdc >= this.cfg.minUsdc;
  }

  /** Held back: the run's event was posted within realertMs, or its route was, and it does not outpay what was sent. */
  private heldBack(r: LastingRun, ts: number): boolean {
    const event = this.events.get(eventKey(r));
    const pays = runPer1000(r);
    if (event?.bestPer1000Usdc != null && pays != null && pays >= EVENT_OUTPAY * event.bestPer1000Usdc) return false;
    const routeTs = this.history.get(r.key)?.lastAlertTs;
    if (!r.alerted && routeTs != null && ts - routeTs < this.realertMs) {
      r.alerted = true; // same route posted within realertMs: on the tab, not in the channel
      this.dirty = true;
    }
    return r.alerted || (event != null && ts - event.lastAlertTs < this.realertMs);
  }

  private noteBest(r: LastingRun): void {
    if (r.honestUsdc >= (this.cfg.minNowUsdc ?? 0)) r.bestPer1000Usdc = Math.max(r.bestPer1000Usdc ?? 0, runPer1000(r) ?? 0);
  }

  /** Folds one cycle in; returns runs that qualified, are worth a notice now and are not held back (seen this cycle). */
  observe(signals: Signal[], ts: number, moreRoutes?: ReadonlyMap<string, PairAlternative[]>): LastingRun[] {
    const seen = new Set<string>();
    for (const s of signals) {
      const pairs = [
        { ...s, honestTotalNetUsdc: honestTotalNetUsdc(s), size: honestClipSize(s) },
        ...[...(s.alternatives ?? []), ...(moreRoutes?.get(s.pairKey) ?? [])].map((a) => ({ ...a, size: a.maxExecutableSize })),
      ];
      for (const p of pairs) {
        if (classifyPair(p) !== 'headline') continue;
        const key = `${s.pairKey}|${p.buyVenue}|${p.sellVenue}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const honest = p.honestTotalNetUsdc ?? 0;
        const kind = incidentKind(p);
        const r = this.runs.get(key);
        if (r && ts - r.lastSeenTs <= this.cfg.joinMs) {
          r.lastSeenTs = ts;
          r.honestUsdc = honest;
          r.netPerContractUsdc = p.netAfterCapitalUsdc;
          r.size = p.size;
          r.capitalPerContractUsdc = p.capitalUsdc ?? null;
          r.roiApyPct = p.roiApyPct ?? null;
          r.kind = kind;
          r.orderFeesUsdc = orderFeesUsdc(p);
          r.closingRiskUsdc = closingRiskUsdc(p, s.underlying);
          if (honest > r.peakHonestUsdc) {
            r.peakHonestUsdc = honest;
            r.peakSize = p.size;
            r.peakCapitalPerContractUsdc = p.capitalUsdc ?? null;
          }
          this.noteBest(r);
          if (r.recurrence > 0) this.dirty = true; // a qualified run's progress is saved too (throttled by the caller)
          continue;
        }
        if (r) this.close(r);
        const run: LastingRun = {
          key,
          pairKey: s.pairKey,
          underlying: s.underlying,
          buyVenue: p.buyVenue!,
          sellVenue: p.sellVenue!,
          kind,
          startTs: ts,
          lastSeenTs: ts,
          peakHonestUsdc: honest,
          honestUsdc: honest,
          netPerContractUsdc: p.netAfterCapitalUsdc,
          size: p.size,
          capitalPerContractUsdc: p.capitalUsdc ?? null,
          roiApyPct: p.roiApyPct ?? null,
          orderFeesUsdc: orderFeesUsdc(p),
          peakSize: p.size,
          peakCapitalPerContractUsdc: p.capitalUsdc ?? null,
          closingRiskUsdc: closingRiskUsdc(p, s.underlying),
          expiryTs: s.expiryTs,
          alerted: false,
          recurrence: 0,
        };
        this.noteBest(run);
        this.runs.set(key, run);
      }
    }
    for (const r of [...this.runs.values()]) {
      if (ts - r.lastSeenTs > this.cfg.joinMs) {
        this.runs.delete(r.key);
        this.close(r);
      }
    }
    const due: LastingRun[] = [];
    for (const r of this.runs.values()) {
      if (!seen.has(r.key) || !this.qualifies(r)) continue;
      if (r.recurrence === 0) {
        const h = this.routeHistory(r.key, ts);
        h.qualifiedStarts.push(r.startTs);
        r.recurrence = h.qualifiedStarts.length;
        this.dirty = true;
      }
      const posted = r.alerted && (this.history.get(r.key)?.lastAlertTs ?? -Infinity) >= r.startTs;
      if (posted || !this.worthPosting(r) || this.heldBack(r, ts)) continue;
      due.push(r);
    }
    return due;
  }

  /** The route's history with entries older than 24 h dropped. */
  private routeHistory(key: string, now: number): RouteHistory {
    const h = this.history.get(key) ?? { lastAlertTs: null, qualifiedStarts: [] };
    h.qualifiedStarts = h.qualifiedStarts.filter((t) => now - t <= ENDED_KEEP_MS);
    this.history.set(key, h);
    return h;
  }

  markAlerted(keys: Iterable<string>, ts = Date.now()): void {
    for (const k of keys) {
      const r = this.runs.get(k);
      if (r) {
        r.alerted = true;
        const event = this.events.get(eventKey(r));
        const sent = event && ts - event.lastAlertTs < this.realertMs ? event.bestPer1000Usdc : null;
        const pays = runPer1000(r);
        this.events.set(eventKey(r), { lastAlertTs: ts, bestPer1000Usdc: sent != null && pays != null ? Math.max(sent, pays) : (pays ?? sent) });
      }
      this.routeHistory(k, ts).lastAlertTs = ts;
      this.dirty = true;
    }
  }

  private close(r: LastingRun): void {
    if (!this.qualifies(r)) return;
    this.ended.unshift({ ...r, endedTs: r.lastSeenTs });
    if (this.ended.length > ENDED_MAX) this.ended.length = ENDED_MAX;
    this.dirty = true;
  }

  /** Saveable state; clears `dirty`. Routes with nothing in the last 24 h are dropped. */
  toJSON(now = Date.now()): LastingState {
    this.dirty = false;
    for (const [k, h] of this.history) {
      h.qualifiedStarts = h.qualifiedStarts.filter((t) => now - t <= ENDED_KEEP_MS);
      if (h.qualifiedStarts.length === 0 && (h.lastAlertTs == null || now - h.lastAlertTs > ENDED_KEEP_MS)) this.history.delete(k);
    }
    for (const [k, e] of this.events) if (now - e.lastAlertTs > ENDED_KEEP_MS) this.events.delete(k);
    return {
      v: 1,
      runs: [...this.runs.values()],
      ended: this.ended.filter((e) => now - e.endedTs <= ENDED_KEEP_MS),
      history: [...this.history.entries()],
      events: [...this.events.entries()],
    };
  }

  /** Loads saved state. Runs last seen more than joinMs before the next cycle end on that cycle. */
  restore(state: LastingState): void {
    if (state?.v !== 1 || !Array.isArray(state.runs) || !Array.isArray(state.ended) || !Array.isArray(state.history)) return;
    this.runs = new Map(state.runs.map((r) => [r.key, { ...r, recurrence: r.recurrence ?? 0 }]));
    this.ended = state.ended.map((e) => ({ ...e, recurrence: e.recurrence ?? 0 }));
    this.history = new Map(state.history);
    this.events = new Map(Array.isArray(state.events) ? state.events : []);
  }

  snapshot(now: number): LastingSnapshot {
    this.ended = this.ended.filter((e) => now - e.endedTs <= ENDED_KEEP_MS);
    return {
      thresholds: this.cfg,
      open: [...this.runs.values()].filter((r) => this.qualifies(r)).sort((a, b) => a.startTs - b.startTs),
      ended: this.ended,
    };
  }
}

export interface Incident {
  /** The best run's cause. */
  kind: IncidentKind;
  underlying: string;
  runs: LastingRun[];
}

/** Best pay per $1,000 first; runs whose capital is unknown after them, by total. */
const byPay = (a: LastingRun, b: LastingRun) => (runPer1000(b) ?? -Infinity) - (runPer1000(a) ?? -Infinity) || b.honestUsdc - a.honestUsdc;

/** One incident per event; best run first, incidents by their best run. */
export function groupIncidents(runs: LastingRun[]): Incident[] {
  const by = new Map<string, LastingRun[]>();
  for (const r of runs) by.set(eventKey(r), [...(by.get(eventKey(r)) ?? []), r]);
  return [...by.values()]
    .map((g) => g.sort(byPay))
    .sort((a, b) => byPay(a[0]!, b[0]!))
    .map((g) => ({ kind: g[0]!.kind, underlying: g[0]!.underlying, runs: g }));
}

const minutes = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);

/** Saved lasting state, or null when the file is missing or unreadable (start empty). */
export function loadLastingState(file: string): LastingState | null {
  try {
    if (!existsSync(file)) return null;
    const s = JSON.parse(readFileSync(file, 'utf8')) as LastingState;
    return s?.v === 1 ? s : null;
  } catch (err) {
    console.warn('[lasting] ignoring unreadable state file:', err instanceof Error ? err.message : err);
    return null;
  }
}

export function saveLastingState(file: string, state: LastingState): void {
  writeFileSync(file, JSON.stringify(state));
}

/** " · $X capital · APY y%": what the clip ties up and the annualized return on it. */
export function capitalNote(perContract: number | null | undefined, size: number | null | undefined, apyPct: number | null | undefined): string {
  const capital = perContract != null && size != null && size > 0 ? perContract * size : null;
  return (capital != null ? ` · $${capital.toFixed(0)} capital` : '') + (apyPct != null ? ` · APY ${apyPct.toFixed(0)}%` : '');
}

/** " · closing-price risk ±$X": what the venues' different closing prices could add or take on this clip. */
export function closingRiskNote(perContract: number | null | undefined, size: number | null | undefined, totalUsdc: number | null | undefined): string {
  if (perContract == null || size == null || !(size > 0)) return '';
  const risk = perContract * size;
  if (risk < 1) return '';
  return ` · closing-price risk ±${usd(risk)}${totalUsdc != null && risk > totalUsdc ? ' (more than the profit)' : ''}`;
}

const usd = (x: number) => `$${x.toLocaleString('en-US', x < 10 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 })}`;
const label = (v: Venue) => VENUE_SPECS[v]?.label ?? v;

function untilExpiry(ms: number): string {
  const d = ms / 86_400_000;
  return d < 1 ? `${Math.max(1, Math.round(d * 24))} h` : `${d < 10 ? d.toFixed(1) : d.toFixed(0)} d`;
}

function formatRun(r: LastingRun, now: number, withRoute: boolean): string {
  const capital = r.capitalPerContractUsdc != null && r.size != null ? r.capitalPerContractUsdc * r.size : null;
  const pct = capital != null && capital > 0 ? (r.honestUsdc / capital) * 100 : null;
  const per1000 = runPer1000(r);
  return (
    `• ${r.pairKey}${withRoute ? ` · ${label(r.buyVenue)} → ${label(r.sellVenue)}` : ''}: ${usd(r.honestUsdc)}` +
    (capital != null && pct != null ? ` on ${usd(capital)} (${pct.toFixed(pct < 1 ? 2 : 1)}%)` : '') +
    (capital != null && capital > 1000 && per1000 != null ? ` = ${usd(per1000)} per $1,000` : '') +
    ` · open ${minutes(now - r.startTs)}` +
    (r.expiryTs != null && r.expiryTs > now ? ` · expires in ${untilExpiry(r.expiryTs - now)}` : '') +
    closingRiskNote(r.closingRiskUsdc, r.size, r.honestUsdc) +
    (r.recurrence > 1 ? ` · ↻ run ${r.recurrence} in 24 h` : '')
  );
}

/** The event's 3 best contracts, each on its best route. */
export function formatIncident(g: Incident, now: number): string {
  const byContract = new Map<string, LastingRun>();
  for (const r of g.runs) if (!byContract.has(r.pairKey)) byContract.set(r.pairKey, r);
  const rows = [...byContract.values()];
  const first = g.runs[0]!;
  const oneRoute = g.runs.every((r) => r.buyVenue === first.buyVenue && r.sellVenue === first.sellVenue);
  const off = offVenue(first);
  const title =
    oneRoute || off == null
      ? `buy ${label(first.buyVenue)} → sell ${label(first.sellVenue)}`
      : off.side === 'sell' ? `sell to ${label(off.venue)}` : `buy from ${label(off.venue)}`;
  return [
    `⏳ LASTING GAP — ${g.underlying} · ${title}`,
    ...rows.slice(0, 3).map((r) => formatRun(r, now, !oneRoute)),
    ...(rows.length > 3 ? [`+ ${rows.length - 3} more contracts`] : []),
    `why: ${INCIDENT_NOTE[g.kind]}`,
  ].join('\n');
}
