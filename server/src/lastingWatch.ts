import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { honestClipSize, honestTotalNetUsdc, orderFeesUsdc, type PairAlternative, type Signal, type Venue } from '@options-arb/shared';
import { classifyPair } from './episodes';

/**
 * Lasting-gap lane (row 110): a notice when a headline-tier gap has stayed open, not when it flashes.
 * Most gaps live one cycle (7-day box summary, 2026-12-15: ETH OKX → Hypercall 1,363 flicker-merged gaps,
 * 3 lasting 10+ min at $5+). The ones the owner traded or wanted lasted: a Hypercall maker bidding over
 * Derive for days, a one-off Derive maker, Gate's options index stuck ~1% low for ~30 min, Olive's
 * AMM vol. Each contract × venue pair is a run that survives absences up to `joinMs` (the episode
 * summary's flicker join); it alerts once when it has lasted `minMs` and peaked at `minUsdc` (honest
 * total). Runs are labelled by what the flags say caused them, and one cycle's new runs are grouped per
 * incident (kind × underlying × venue pair) so a 40-contract index event is one message.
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

export const INCIDENT_LABEL: Record<IncidentKind, string> = {
  index_drift: 'index drift',
  olive_iv: 'Olive AMM vol',
  maker_quote: 'RFQ maker quote',
  book_outlier: 'book far off its mark',
  book_gap: 'book gap',
};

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

/** What `toJSON` saves and `restore` reads (DATA_DIR/lasting.json). */
export interface LastingState {
  v: 1;
  runs: LastingRun[];
  ended: Array<LastingRun & { endedTs: number }>;
  history: Array<[string, RouteHistory]>;
}

export class LastingWatch {
  private runs = new Map<string, LastingRun>();
  private ended: Array<LastingRun & { endedTs: number }> = [];
  private history = new Map<string, RouteHistory>();
  /** Something worth saving changed since the last `toJSON`. */
  dirty = false;

  constructor(readonly cfg: LastingConfig) {}

  private get realertMs(): number {
    return this.cfg.realertMs ?? DEFAULT_REALERT_MS;
  }

  private qualifies(r: LastingRun): boolean {
    if (r.peakHonestUsdc < this.cfg.minUsdc) return false;
    const age = r.lastSeenTs - r.startTs;
    const instant = this.cfg.instantUsdc ?? 0;
    if (instant > 0 && r.peakHonestUsdc >= instant && age > 0) return true;
    return age >= (r.kind === 'maker_quote' ? Math.min(this.cfg.makerMinMs ?? this.cfg.minMs, this.cfg.minMs) : this.cfg.minMs);
  }

  /** Folds one cycle in; returns runs that qualified and have not been alerted (seen this cycle). */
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
          if (honest > r.peakHonestUsdc) {
            r.peakHonestUsdc = honest;
            r.peakSize = p.size;
            r.peakCapitalPerContractUsdc = p.capitalUsdc ?? null;
          }
          if (r.recurrence > 0) this.dirty = true; // a qualified run's progress is saved too (throttled by the caller)
          continue;
        }
        if (r) this.close(r);
        this.runs.set(key, {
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
          alerted: false,
          recurrence: 0,
        });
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
      if (r.alerted) continue;
      const last = this.history.get(r.key)?.lastAlertTs;
      if (last != null && ts - last < this.realertMs) {
        r.alerted = true; // same route posted within realertMs: on the tab, not in the channel
        this.dirty = true;
        continue;
      }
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
      if (r) r.alerted = true;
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
    return {
      v: 1,
      runs: [...this.runs.values()],
      ended: this.ended.filter((e) => now - e.endedTs <= ENDED_KEEP_MS),
      history: [...this.history.entries()],
    };
  }

  /** Loads saved state. Runs last seen more than joinMs before the next cycle end on that cycle. */
  restore(state: LastingState): void {
    if (state?.v !== 1 || !Array.isArray(state.runs) || !Array.isArray(state.ended) || !Array.isArray(state.history)) return;
    this.runs = new Map(state.runs.map((r) => [r.key, { ...r, recurrence: r.recurrence ?? 0 }]));
    this.ended = state.ended.map((e) => ({ ...e, recurrence: e.recurrence ?? 0 }));
    this.history = new Map(state.history);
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
  kind: IncidentKind;
  underlying: string;
  buyVenue: Venue;
  sellVenue: Venue;
  runs: LastingRun[];
}

/** One incident per kind × underlying × venue pair; best run first, incidents by best peak. */
export function groupIncidents(runs: LastingRun[]): Incident[] {
  const by = new Map<string, Incident>();
  for (const r of runs) {
    const k = `${r.kind}|${r.underlying}|${r.buyVenue}|${r.sellVenue}`;
    const g = by.get(k) ?? { kind: r.kind, underlying: r.underlying, buyVenue: r.buyVenue, sellVenue: r.sellVenue, runs: [] };
    g.runs.push(r);
    by.set(k, g);
  }
  const out = [...by.values()];
  for (const g of out) g.runs.sort((a, b) => b.peakHonestUsdc - a.peakHonestUsdc);
  return out.sort((a, b) => b.runs[0]!.peakHonestUsdc - a.runs[0]!.peakHonestUsdc);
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

export function formatIncident(g: Incident, now: number): string {
  const top = g.runs.slice(0, 3).map(
    (r) =>
      `• ${r.pairKey} — now $${r.honestUsdc.toFixed(0)} (peak $${r.peakHonestUsdc.toFixed(0)})` +
      `${r.netPerContractUsdc != null ? ` · $${r.netPerContractUsdc.toFixed(2)}/ctr` : ''}${r.size != null ? ` × ${r.size >= 10 ? r.size.toFixed(0) : r.size.toFixed(2)}` : ''}` +
      capitalNote(r.capitalPerContractUsdc, r.size, r.roiApyPct) +
      ` · open ${minutes(now - r.startTs)}` +
      `${r.recurrence > 1 ? ` · ↻ run ${r.recurrence} in 24 h` : ''}`,
  );
  const more = g.runs.length > 3 ? [`+ ${g.runs.length - 3} more contracts`] : [];
  return [
    `⏳ LASTING GAP — ${INCIDENT_LABEL[g.kind]} · ${g.underlying} · buy ${g.buyVenue} → sell ${g.sellVenue}`,
    ...top,
    ...more,
    `why: ${INCIDENT_NOTE[g.kind]}`,
  ].join('\n');
}
