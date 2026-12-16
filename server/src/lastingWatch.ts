import { honestClipSize, honestTotalNetUsdc, type PairAlternative, type Signal, type Venue } from '@options-arb/shared';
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
  alerted: boolean;
}

export interface LastingConfig {
  minMs: number;
  minUsdc: number;
  joinMs: number;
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

export class LastingWatch {
  private runs = new Map<string, LastingRun>();
  private ended: Array<LastingRun & { endedTs: number }> = [];

  constructor(readonly cfg: LastingConfig) {}

  private qualifies(r: LastingRun): boolean {
    return r.lastSeenTs - r.startTs >= this.cfg.minMs && r.peakHonestUsdc >= this.cfg.minUsdc;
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
          r.kind = kind;
          if (honest > r.peakHonestUsdc) r.peakHonestUsdc = honest;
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
          alerted: false,
        });
      }
    }
    for (const r of [...this.runs.values()]) {
      if (ts - r.lastSeenTs > this.cfg.joinMs) {
        this.runs.delete(r.key);
        this.close(r);
      }
    }
    return [...this.runs.values()].filter((r) => !r.alerted && seen.has(r.key) && this.qualifies(r));
  }

  markAlerted(keys: Iterable<string>): void {
    for (const k of keys) {
      const r = this.runs.get(k);
      if (r) r.alerted = true;
    }
  }

  private close(r: LastingRun): void {
    if (!this.qualifies(r)) return;
    this.ended.unshift({ ...r, endedTs: r.lastSeenTs });
    if (this.ended.length > ENDED_MAX) this.ended.length = ENDED_MAX;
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

const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`;

export function formatIncident(g: Incident, now: number): string {
  const top = g.runs.slice(0, 3).map(
    (r) =>
      `• ${r.pairKey} — now $${r.honestUsdc.toFixed(0)} (peak $${r.peakHonestUsdc.toFixed(0)})` +
      `${r.netPerContractUsdc != null ? ` · $${r.netPerContractUsdc.toFixed(2)}/ctr` : ''}${r.size != null ? ` × ${r.size >= 10 ? r.size.toFixed(0) : r.size.toFixed(2)}` : ''}` +
      ` · open ${minutes(now - r.startTs)}`,
  );
  const more = g.runs.length > 3 ? [`+ ${g.runs.length - 3} more contracts`] : [];
  return [
    `⏳ LASTING GAP — ${INCIDENT_LABEL[g.kind]} · ${g.underlying} · buy ${g.buyVenue} → sell ${g.sellVenue}`,
    ...top,
    ...more,
    `why: ${INCIDENT_NOTE[g.kind]}`,
  ].join('\n');
}
