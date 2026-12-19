import type { OptionKind } from '../types';
import { normCdf } from './bs';
import { hypercallPortfolioMargin, type Liquidation, type PortfolioOption } from './margin';

/**
 * A Hypercall account as its public, read-only portfolio API reports it
 * (`GET api.hypercall.xyz/portfolio?wallet=…`, CORS open — row 109):
 * `span_margin.{equity, initial_margin_required, maintenance_margin_required}` are the account totals;
 * `margin_summary.{initial_margin, maintenance_margin}` are headroom (equity − requirement), not requirements.
 * Positions carry a signed `amount` (short < 0) and `notional_value` = amount × the position's value.
 */
export interface HypercallPosition {
  symbol: string;
  underlying: string;
  instrumentType: string;
  /** Options only. */
  kind: OptionKind | null;
  strike: number | null;
  /** YYYYMMDD from the symbol; the expiry time comes from the venue's options summary. */
  expiryDate: string | null;
  amount: number;
  entryPrice: number;
  /** Per-contract value at the snapshot (notional_value / amount). */
  value: number | null;
  unrealizedPnl: number;
}

export interface HypercallAccount {
  mode: string;
  equity: number;
  imRequired: number;
  mmRequired: number;
  positions: HypercallPosition[];
  snapshotTs: number | null;
}

const OPTION_SYMBOL = /^([A-Z0-9]+)-(\d{8})-(\d+(?:\.\d+)?)-([CP])$/;

const toNum = (v: unknown): number => (v == null || v === '' ? NaN : Number(v));

export function parseHypercallPortfolio(json: unknown): HypercallAccount | null {
  const d = (json as { data?: unknown })?.data as Record<string, unknown> | undefined;
  if (!d || typeof d !== 'object') return null;
  const span = (d.span_margin ?? {}) as Record<string, unknown>;
  const summary = (d.margin_summary ?? {}) as Record<string, unknown>;
  const equity = toNum(span.equity ?? summary.equity);
  const imRequired = toNum(span.initial_margin_required);
  const mmRequired = toNum(span.maintenance_margin_required);
  if (![equity, imRequired, mmRequired].every(Number.isFinite)) return null;
  const positions: HypercallPosition[] = [];
  for (const p of Array.isArray(d.positions) ? (d.positions as Record<string, unknown>[]) : []) {
    const symbol = String(p.symbol ?? '');
    const amount = toNum(p.amount);
    if (!symbol || !Number.isFinite(amount) || amount === 0) continue;
    const m = OPTION_SYMBOL.exec(symbol);
    const notional = toNum(p.notional_value);
    positions.push({
      symbol,
      underlying: m ? m[1] : symbol.split('-')[0],
      instrumentType: String(p.instrument_type ?? (m ? 'option' : 'unknown')),
      kind: m ? (m[4] === 'C' ? 'call' : 'put') : null,
      strike: m ? Number(m[3]) : null,
      expiryDate: m ? m[2] : null,
      amount,
      entryPrice: toNum(p.entry_price),
      value: Number.isFinite(notional) ? notional / amount : null,
      unrealizedPnl: toNum(p.unrealized_pnl) || 0,
    });
  }
  return {
    mode: String(d.margin_mode ?? summary.mode ?? 'unknown'),
    equity,
    imRequired,
    mmRequired,
    positions,
    snapshotTs: typeof d.portfolio_snapshot_timestamp_ms === 'number' ? d.portfolio_snapshot_timestamp_ms : null,
  };
}

export interface AccountUnderlyingInput {
  spot: number;
  /** This underlying's option positions, priced (tau, mark IV). */
  legs: readonly PortfolioOption[];
  /** Hypercall's reported account totals. */
  equity: number;
  imRequired: number;
  mmRequired: number;
  /** σ distance = |ln(level/spot)| / (sigmaVol·√sigmaTau). */
  sigmaVol: number;
  sigmaTau: number;
}

export interface AccountAddition {
  leg: PortfolioOption;
  /** Fill price per contract (a sale credits amount × price). */
  price: number;
}

export interface AccountUnderlyingPlan {
  /** The model's requirement for this underlying's book (before any addition). */
  modelIm: number;
  modelMm: number;
  equity: number;
  im: number;
  mm: number;
  /** equity − IM: what is left to add risk with. */
  available: number;
  /** equity − MM. */
  buffer: number;
  sigmaMove: number;
  liquidationDown: Liquidation;
  liquidationUp: Liquidation;
  /** The clock moved on until the nearest expiry is 24 h away, same IVs. */
  lastDayDown: Liquidation;
  lastDayUp: Liquidation;
  /** Every IV + 20 pts. */
  volUpDown: Liquidation;
  volUpUp: Liquidation;
}

/**
 * One underlying of a Hypercall portfolio-margin account, optionally after adding a trade. Everything
 * else in the account (other underlyings, and the model's error on this one) is held at the gap
 * between Hypercall's reported requirement and the model's — so "now" matches Hypercall exactly and
 * only this underlying's spot moves. Liquidation: equity below MM (docs margining/liquidation).
 */
export function planHypercallUnderlying(
  p: AccountUnderlyingInput,
  add?: AccountAddition,
  /** Which liquidation searches to run; the rest read { none: true }. Sizing loops ask for less. */
  searches: 'all' | 'down' | 'up' | 'none' = 'all',
): AccountUnderlyingPlan | null {
  if (!(p.spot > 0) || !(p.sigmaVol > 0) || !(p.sigmaTau > 0)) return null;
  const base = hypercallPortfolioMargin(p.legs, p.spot);
  const otherIm = p.imRequired - base.im;
  const otherMm = p.mmRequired - base.mm;
  const legs = add ? [...p.legs, add.leg] : [...p.legs];
  const now = hypercallPortfolioMargin(legs, p.spot);
  const equity = add ? p.equity - add.leg.amount * add.price + (now.value - base.value) : p.equity;
  const cash = equity - now.value;
  const sigmaMove = p.sigmaVol * Math.sqrt(p.sigmaTau);
  const nearest = Math.min(...legs.map((l) => l.tauYears));
  const dayShift = Number.isFinite(nearest) ? Math.max(0, nearest - 24 / 8760) : 0;

  const search = (dir: 'down' | 'up', shift: number, volShift: number): Liquidation => {
    if (searches === 'none' || (searches !== 'all' && searches !== dir) || ((shift > 0 || volShift > 0) && searches !== 'all')) return { none: true };
    const book = shift > 0 ? legs.map((l) => ({ ...l, tauYears: Math.max(l.tauYears - shift, 1e-9) })) : legs;
    const ok = (s: number) => {
      const m = hypercallPortfolioMargin(book, s, volShift);
      return cash + m.value >= otherMm + m.mm;
    };
    if (legs.length === 0) return { none: true };
    if (!ok(p.spot)) return { belowNow: true };
    let safe = p.spot;
    let bad = dir === 'down' ? p.spot * 0.01 : p.spot * 20;
    if (ok(bad)) return { none: true };
    for (let i = 0; i < 60; i++) {
      const m = (safe + bad) / 2;
      if (ok(m)) safe = m;
      else bad = m;
    }
    const sigmas = Math.abs(Math.log(safe / p.spot)) / sigmaMove;
    return { spot: safe, sigmas, touchProb: Math.min(1, 2 * normCdf(-sigmas)), endProb: normCdf(-sigmas) };
  };

  const im = otherIm + now.im;
  const mm = otherMm + now.mm;
  return {
    modelIm: base.im,
    modelMm: base.mm,
    equity,
    im,
    mm,
    available: equity - im,
    buffer: equity - mm,
    sigmaMove,
    liquidationDown: search('down', 0, 0),
    liquidationUp: search('up', 0, 0),
    lastDayDown: search('down', dayShift, 0),
    lastDayUp: search('up', dayShift, 0),
    volUpDown: search('down', 0, 0.2),
    volUpUp: search('up', 0, 0.2),
  };
}

/**
 * The most contracts of `add` the account can open: equity covers IM after the trade (docs margining).
 * Searched in whole multiples of `step` (1 by default; 0.01 for fractional sizes such as BTC), up to `cap`.
 */
export function maxAdditionalContracts(p: AccountUnderlyingInput, leg: Omit<PortfolioOption, 'amount'>, side: 'sell' | 'buy', price: number, cap = 1_000_000, step = 1): number {
  if (step === 1) return searchUnits(p, leg, side, price, cap, 1);
  return +(searchUnits(p, leg, side, price, Math.floor(cap / step + 1e-9), step) * step).toFixed(10);
}

function searchUnits(p: AccountUnderlyingInput, leg: Omit<PortfolioOption, 'amount'>, side: 'sell' | 'buy', price: number, cap: number, unit: number): number {
  const fits = (n: number) => {
    const plan = planHypercallUnderlying(p, { leg: { ...leg, amount: (side === 'sell' ? -n : n) * unit }, price }, 'none');
    return plan != null && plan.available >= 0;
  };
  if (cap < 1 || !fits(1)) return 0;
  let lo = 1;
  let hi = 2;
  while (hi < cap && fits(hi)) {
    lo = hi;
    hi *= 2;
  }
  if (hi >= cap && fits(cap)) return cap;
  while (hi - lo > 1) {
    const m = Math.floor((lo + hi) / 2);
    if (fits(m)) lo = m;
    else hi = m;
  }
  return lo;
}

/**
 * The most contracts of `add` (up to `max`) after which the account's liquidation, on the side the
 * addition loses on (puts sold: down; calls sold: up), still sits at least `sigmas` one-σ moves away.
 */
export function additionalContractsForSigmas(p: AccountUnderlyingInput, leg: Omit<PortfolioOption, 'amount'>, side: 'sell' | 'buy', price: number, sigmas: number, max: number): number {
  const down = (leg.kind === 'put') === (side === 'sell');
  const far = (n: number) => {
    const plan = planHypercallUnderlying(p, { leg: { ...leg, amount: side === 'sell' ? -n : n }, price }, down ? 'down' : 'up');
    if (!plan) return false;
    const l = down ? plan.liquidationDown : plan.liquidationUp;
    return 'none' in l || ('sigmas' in l && l.sigmas >= sigmas);
  };
  if (!far(0)) return 0;
  if (far(max)) return max;
  let lo = 0;
  let hi = max;
  while (hi - lo > 1) {
    const m = Math.floor((lo + hi) / 2);
    if (far(m)) lo = m;
    else hi = m;
  }
  return lo;
}
