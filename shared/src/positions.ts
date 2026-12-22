import type { LiteQuote, MatchRowLite, OptionKind, Venue } from './types';

/**
 * A Derive subaccount as its public, read-only `public/margin_watch` reports it (row 120): `subaccount_value`
 * is collateral plus positions at mark; the account's `initial_margin` / `maintenance_margin` are **headroom**
 * (value − requirement), each position's are its requirement as a negative number. `average_price` includes
 * fees (a short's is below `average_price_excl_fees`). `liquidation_price` is Derive's, per position.
 */
export interface DerivePosition {
  instrument: string;
  underlying: string;
  instrumentType: string;
  kind: OptionKind | null;
  strike: number | null;
  /** YYYYMMDD from the instrument name. */
  expiryDate: string | null;
  amount: number;
  /** Average fill price including fees. */
  avgPrice: number;
  mark: number | null;
  index: number | null;
  unrealizedPnl: number;
  liquidationPrice: number | null;
}

export interface DeriveSubaccount {
  subaccountId: number;
  marginType: string;
  value: number;
  /** value − initial requirement: what new positions can still use. */
  imHeadroom: number;
  /** value − maintenance requirement: the buffer before liquidation. */
  mmHeadroom: number;
  positions: DerivePosition[];
}

const OPTION_NAME = /^([A-Z0-9]+)-(\d{8})-(\d+(?:\.\d+)?)-([CP])$/;
const toNum = (v: unknown): number => (v == null || v === '' ? NaN : Number(v));
const orNull = (v: unknown): number | null => {
  const n = toNum(v);
  return Number.isFinite(n) ? n : null;
};

export function parseDeriveMarginWatch(json: unknown): DeriveSubaccount | null {
  const r = ((json as { result?: unknown })?.result ?? json) as Record<string, unknown> | undefined;
  if (!r || typeof r !== 'object') return null;
  const value = toNum(r.subaccount_value);
  const imHeadroom = toNum(r.initial_margin);
  const mmHeadroom = toNum(r.maintenance_margin);
  const subaccountId = toNum(r.subaccount_id);
  if (![value, imHeadroom, mmHeadroom, subaccountId].every(Number.isFinite)) return null;
  const positions: DerivePosition[] = [];
  for (const p of Array.isArray(r.positions) ? (r.positions as Record<string, unknown>[]) : []) {
    const instrument = String(p.instrument_name ?? '');
    const amount = toNum(p.amount);
    if (!instrument || !Number.isFinite(amount) || amount === 0) continue;
    const m = OPTION_NAME.exec(instrument);
    positions.push({
      instrument,
      underlying: m ? m[1] : instrument.split('-')[0],
      instrumentType: String(p.instrument_type ?? 'unknown'),
      kind: m ? (m[4] === 'C' ? 'call' : 'put') : null,
      strike: m ? Number(m[3]) : null,
      expiryDate: m ? m[2] : null,
      amount,
      avgPrice: toNum(p.average_price),
      mark: orNull(p.mark_price),
      index: orNull(p.index_price),
      unrealizedPnl: toNum(p.unrealized_pnl) || 0,
      liquidationPrice: orNull(p.liquidation_price),
    });
  }
  return { subaccountId, marginType: String(r.margin_type ?? 'unknown'), value, imHeadroom, mmHeadroom, positions };
}

/** One option position on one venue, entry price including fees where the venue reports them. */
export interface HeldLeg {
  venue: Venue;
  instrument: string;
  underlying: string;
  kind: OptionKind;
  strike: number;
  /** YYYYMMDD. */
  expiryDate: string;
  amount: number;
  entry: number;
  /** The venue's own liquidation price for this position, when it reports one (Derive). */
  liquidationPrice?: number | null;
}

/** A long on one venue against a short of the same contract on another: the cross-venue hedge. */
export interface HeldPair {
  key: string;
  underlying: string;
  kind: OptionKind;
  strike: number;
  expiryDate: string;
  size: number;
  long: HeldLeg;
  short: HeldLeg;
}

export interface HeldPositions {
  pairs: HeldPair[];
  /** What no opposite leg hedges: whole positions, or the excess of the larger leg. */
  unhedged: HeldLeg[];
}

const contractKey = (l: Pick<HeldLeg, 'underlying' | 'expiryDate' | 'strike' | 'kind'>) => `${l.underlying}|${l.expiryDate}|${l.strike}|${l.kind}`;

/** Pairs each contract's longs with its shorts on other venues, largest first; leftovers are unhedged. */
export function pairHeldLegs(legs: HeldLeg[]): HeldPositions {
  const groups = new Map<string, HeldLeg[]>();
  for (const l of legs) if (l.amount !== 0) (groups.get(contractKey(l)) ?? groups.set(contractKey(l), []).get(contractKey(l))!).push(l);
  const pairs: HeldPair[] = [];
  const unhedged: HeldLeg[] = [];
  for (const [key, group] of groups) {
    const longs = group.filter((l) => l.amount > 0).map((l) => ({ ...l })).sort((a, b) => b.amount - a.amount);
    const shorts = group.filter((l) => l.amount < 0).map((l) => ({ ...l })).sort((a, b) => a.amount - b.amount);
    for (const lo of longs) {
      for (const sh of shorts) {
        if (lo.amount <= 0) break;
        if (sh.amount >= 0 || sh.venue === lo.venue) continue;
        const size = Math.min(lo.amount, -sh.amount);
        pairs.push({ key: `${key}|${lo.venue}|${sh.venue}`, underlying: lo.underlying, kind: lo.kind, strike: lo.strike, expiryDate: lo.expiryDate, size, long: { ...lo, amount: size }, short: { ...sh, amount: -size } });
        lo.amount -= size;
        sh.amount += size;
      }
    }
    for (const l of [...longs, ...shorts]) if (Math.abs(l.amount) > 1e-9) unhedged.push(l);
  }
  return { pairs, unhedged };
}

/**
 * The app's quote for a held leg: the lite row of the same contract (underlying, date, strike, kind) that
 * carries the leg's venue. Expiry times differ between venues on one date (Derive WTI 19:30, Hypercall 21:00),
 * so the venue decides between same-date rows.
 */
export function quoteForLeg(rows: MatchRowLite[], leg: Pick<HeldLeg, 'venue' | 'underlying' | 'expiryDate' | 'strike' | 'kind'>): LiteQuote | null {
  for (const r of rows) {
    if (r.underlying !== leg.underlying || r.kind !== leg.kind || r.strike !== leg.strike) continue;
    if (r.expiryDate.replace(/-/g, '') !== leg.expiryDate) continue;
    const q = r.venues[leg.venue];
    if (q) return q;
  }
  return null;
}

export interface PairValue {
  /** (short entry − long entry) × size: what the pair pays if both legs settle at one price. */
  lockedUsdc: number;
  /** Closing both legs now at the fee-adjusted touch (sell the long at its bid, buy the short back at its ask); null if a side has no quote. */
  closeNowUsdc: number | null;
  /** closeNow ÷ locked, when locked > 0. */
  captured: number | null;
  /** The touch size on the thinner side, when it is below the pair's size: the rest would fill at worse prices. */
  thinSize: number | null;
  missing: Venue[];
}

export function pairValue(pair: HeldPair, longQuote: LiteQuote | null, shortQuote: LiteQuote | null): PairValue {
  const lockedUsdc = (pair.short.entry - pair.long.entry) * pair.size;
  const sell = longQuote?.sellEff ?? null;
  const buy = shortQuote?.buyEff ?? null;
  const missing: Venue[] = [];
  if (sell == null) missing.push(pair.long.venue);
  if (buy == null) missing.push(pair.short.venue);
  const closeNowUsdc = sell != null && buy != null ? (sell - pair.long.entry + pair.short.entry - buy) * pair.size : null;
  const depth = Math.min(longQuote?.bidSize ?? Infinity, shortQuote?.askSize ?? Infinity);
  return {
    lockedUsdc,
    closeNowUsdc,
    captured: closeNowUsdc != null && lockedUsdc > 0 ? closeNowUsdc / lockedUsdc : null,
    thinSize: Number.isFinite(depth) && depth < pair.size ? depth : null,
    missing,
  };
}

export interface PositionAlertThresholds {
  /** Alert when a liquidation level is within this fraction of spot. */
  liqWithin: number;
  /** Alert when closing now captures at least this fraction of the locked edge. */
  captureAtLeast: number;
}

export interface PositionAlert {
  key: string;
  text: string;
}

export interface LiquidationWatch {
  key: string;
  label: string;
  spot: number;
  level: number;
}

/** The alerts the current state crosses; the caller notifies each key once until it clears. */
export function positionAlerts(
  pairs: { pair: HeldPair; value: PairValue }[],
  liquidations: LiquidationWatch[],
  t: PositionAlertThresholds,
): PositionAlert[] {
  const out: PositionAlert[] = [];
  for (const l of liquidations) {
    if (!(l.spot > 0) || !(l.level > 0)) continue;
    const dist = Math.abs(l.level / l.spot - 1);
    if (dist <= t.liqWithin) out.push({ key: `liq|${l.key}`, text: `${l.label}: liquidation at ${l.level.toFixed(2)}, ${(dist * 100).toFixed(1)}% from spot ${l.spot.toFixed(2)}` });
  }
  for (const { pair, value } of pairs) {
    if (value.captured != null && value.closeNowUsdc != null && value.captured >= t.captureAtLeast)
      out.push({
        key: `close|${pair.key}`,
        text: `${pair.underlying} ${pair.strike}${pair.kind === 'call' ? 'C' : 'P'} ${pair.expiryDate}: closing now nets $${value.closeNowUsdc.toFixed(0)}, ${(value.captured * 100).toFixed(0)}% of the $${value.lockedUsdc.toFixed(0)} locked`,
      });
  }
  return out;
}
