import type { OptionKind, Venue } from '../types';
import { bsPrice, impliedVol, normCdf } from './bs';

/**
 * Hypercall portfolio-margin requirement for ONE short option contract held as
 * a filled position (docs margining/portfolio-margin, pm-risk-parameters,
 * margin-floor; read 2026-11-20 — DATA_SOURCES row 83):
 *  - mark = Black-Scholes at the venue's mark IV, 5% rate;
 *  - scanning risk = the largest weighted loss over 17 (spot move, vol move,
 *    weight) scenarios — the ±25% / ±40% tails weigh 0.6 / 0.35;
 *  - IM = max(scanning risk, 1.5% × strike) + 1% × spot within 48 h of expiry;
 *  - MM = 0.85 × IM.
 * Resting sell orders reserve more (the unweighted highest scenario price) —
 * this is the requirement after an RFQ fill. Calibrated against Hypercall's
 * own portfolio API on a live 0.01 short BTC-20261127-46000-P (scanning $38.04)
 * and the owner's NVDA-20261216-128-C ticket (IM $3,480.47 / MM $2,958.40 for 200 — row 108).
 */
const SCENARIOS: ReadonlyArray<readonly [spotMove: number, volMove: number, weight: number]> = [
  [0.12, 0.35, 1], [0.08, 0, 1], [0.04, -0.15, 1], [0, 0.35, 1], [0, 0, 1], [0, -0.15, 1],
  [-0.04, -0.15, 1], [-0.08, 0, 1], [-0.12, 0.45, 1], [0.12, 0, 1], [-0.12, 0, 1], [0.08, 0.25, 1],
  [-0.08, 0.35, 1], [-0.25, 0.7, 0.6], [0.25, 0.55, 0.6], [-0.4, 0.9, 0.35], [0.4, 0.7, 0.35],
];
const RATE = 0.05;
const STRIKE_FLOOR = 0.015;
const GAMMA_OVERLAY_SPOT = 0.01;
const GAMMA_OVERLAY_HOURS = 48;
const MM_FRACTION = 0.85;

export interface HypercallShortMarginInput {
  spot: number;
  strike: number;
  kind: OptionKind;
  tauYears: number;
  /** Mark IV as a fraction. */
  vol: number;
}

/** BS value of one option at a 5% rate — how Hypercall marks it (row 83). */
export function markValue(kind: OptionKind, spot: number, strike: number, tauYears: number, vol: number): number {
  const t = Math.max(tauYears, 0);
  return bsPrice({ forward: spot * Math.exp(RATE * t), strike, tauYears: t, vol, discountFactor: Math.exp(-RATE * t), kind });
}

export function hypercallShortMargin({ spot, strike, kind, tauYears, vol }: HypercallShortMarginInput): { imUsd: number; mmUsd: number; scanningUsd: number } {
  const m = hypercallPortfolioMargin([{ kind, strike, tauYears, vol, amount: -1 }], spot);
  return { imUsd: m.im, mmUsd: m.mm, scanningUsd: m.scanning };
}

/** One option position in a Hypercall account; `amount` is signed (short < 0), in contracts. */
export interface PortfolioOption {
  kind: OptionKind;
  strike: number;
  tauYears: number;
  /** Mark IV as a fraction. */
  vol: number;
  amount: number;
}

/**
 * Hypercall portfolio margin for one underlying's options, as its portfolio API breaks it down
 * (`span_margin`, row 109): IM = max(scanning_risk, option_floor) + gamma_overlay, MM = 0.85·IM.
 * Scanning risk = the largest weighted loss of the whole book over the 17 scenarios; the floor
 * (1.5% × strike) and the overlay (1% × spot inside 48 h) count per short contract. `value` is
 * the book's mark (Black-Scholes at mark IV; shorts negative). `volShift` adds to every IV.
 */
export function hypercallPortfolioMargin(
  options: readonly PortfolioOption[],
  spot: number,
  volShift = 0,
): { im: number; mm: number; value: number; scanning: number; floor: number; overlay: number } {
  const book = (s: number, volMove: number) =>
    options.reduce((a, o) => a + o.amount * markValue(o.kind, s, o.strike, o.tauYears, (o.vol + volShift) * (1 + volMove)), 0);
  const value = book(spot, 0);
  const scanning = Math.max(0, ...SCENARIOS.map(([ds, dv, w]) => w * (value - book(spot * (1 + ds), dv))));
  let floor = 0;
  let overlay = 0;
  for (const o of options) {
    if (o.amount >= 0) continue;
    floor += -o.amount * STRIKE_FLOOR * o.strike;
    if (o.tauYears * 8760 <= GAMMA_OVERLAY_HOURS) overlay += -o.amount * GAMMA_OVERLAY_SPOT * spot;
  }
  const im = Math.max(scanning, floor) + overlay;
  return { im, mm: MM_FRACTION * im, value, scanning, floor, overlay };
}

/**
 * Derive's published standard margin (docs reference/standard-margin, standard-margin-parameters.md,
 * read 2026-12-13 — row 108), per short contract, mark as a positive cost:
 *   call IM: max(maxSpotReqCall − OTM/S, minSpotReqCall)·S + mark,   OTM = max(0, K − S)
 *   put IM:  max((maxSpotReqPut − OTM/S)·S, maxStrikeReqPut·K) + mark, OTM = max(0, S − K)
 *   call MM: mmCallSpotReq·S + mark;  put MM: min(mmPutStrikeReq·K, mmPutSpotReq·S) + mark
 * Put spot/strike legs equal the call columns in every group. No catch-all group: an asset the
 * tables don't name (ANT, the stocks Olive wraps, …) takes the strictest documented group (WTI).
 */
interface SpotStrikeReq {
  /** max_spot_req (call and put) */
  maxSpot: number;
  /** min_spot_req_call / max_strike_req_put */
  floor: number;
  /** mm_call_spot_req = mm_put_spot_req = mm_put_strike_req */
  mm: number;
}

const GROUPS: ReadonlyArray<readonly [assets: readonly string[], req: SpotStrikeReq]> = [
  [['BTC', 'ETH', 'XAUT'], { maxSpot: 0.15, floor: 0.13, mm: 0.09 }],
  [['SOL'], { maxSpot: 0.24, floor: 0.18, mm: 0.14 }],
  [['HYPE', 'XRP'], { maxSpot: 0.3, floor: 0.25, mm: 0.18 }],
  [['ZEC', 'ADA', 'CC', 'LIT', 'PUMP', 'VVV'], { maxSpot: 0.35, floor: 0.3, mm: 0.2 }],
  [['NVDA'], { maxSpot: 0.325, floor: 0.275, mm: 0.2 }],
  [['US500', 'US100'], { maxSpot: 0.2, floor: 0.15, mm: 0.12 }],
  [['WTI'], { maxSpot: 0.375, floor: 0.325, mm: 0.25 }],
];
const STRICTEST: SpotStrikeReq = { maxSpot: 0.375, floor: 0.325, mm: 0.25 };

export function deriveStandardReq(underlying: string): SpotStrikeReq {
  return GROUPS.find(([assets]) => assets.includes(underlying))?.[1] ?? STRICTEST;
}

/** Derive standard initial margin for one short option at `mark` (≥ 0), USD. */
export function standardShortInitialMargin(underlying: string, kind: OptionKind, spot: number, strike: number, mark: number): number {
  const { maxSpot, floor } = deriveStandardReq(underlying);
  if (kind === 'call') {
    const otm = Math.max(0, strike - spot);
    return Math.max(maxSpot - otm / spot, floor) * spot + mark;
  }
  const otm = Math.max(0, spot - strike);
  return Math.max((maxSpot - otm / spot) * spot, floor * strike) + mark;
}

/** Derive standard maintenance margin for one short option at `mark` (≥ 0), USD. */
export function standardShortMaintenanceMargin(underlying: string, kind: OptionKind, spot: number, strike: number, mark: number): number {
  const { mm } = deriveStandardReq(underlying);
  return (kind === 'call' ? mm * spot : Math.min(mm * strike, mm * spot)) + mark;
}

export interface ShortLegInput {
  underlying: string;
  kind: OptionKind;
  spot: number;
  strike: number;
  /** The short's price (its bid), per contract. */
  mark: number;
  tauYears: number;
  /** The short venue's mark IV (Hypercall's model needs it). */
  vol: number | null;
}

/** Initial margin for one short on `venue`; null where the short is not a margined position (Olive: an LP role). */
export function shortLegInitialMargin(venue: Venue, p: ShortLegInput): number | null {
  if (venue === 'olive') return null;
  if (venue === 'hypercall' && p.vol != null && p.vol > 0) {
    return hypercallShortMargin({ spot: p.spot, strike: p.strike, kind: p.kind, tauYears: p.tauYears, vol: p.vol }).imUsd;
  }
  return standardShortInitialMargin(p.underlying, p.kind, p.spot, p.strike, p.mark);
}

/**
 * Capital a hedged pair ties up per contract: the long leg's premium plus the short leg's initial
 * margin, the margin capped at full collateral (a cash-secured put locks K, a covered call one
 * underlying). Full collateral where the short is not margined.
 */
export function pairCapitalUsd(sellVenue: Venue, entryPrice: number | null, collateral: number, short: ShortLegInput | null): number {
  const im = short ? shortLegInitialMargin(sellVenue, short) : null;
  if (im == null || !Number.isFinite(im)) return collateral;
  return Math.max(0, entryPrice ?? 0) + Math.min(im, collateral);
}

/**
 * What locking `capitalUsd` until expiry costs, USD: simple interest at `apr`, and nothing for a trade expiring
 * within `freeDays` (CAPITAL_FREE_DAYS, row 127 — the owner's choice; the capital itself is still reported).
 */
export function capitalDragUsd(capitalUsd: number, apr: number, tauYears: number, freeDays = 0): number {
  return freeDays > 0 && tauYears * 365 <= freeDays ? 0 : capitalUsd * apr * tauYears;
}

/** A short sold on `sellVenue`, hedged by the same option bought on another venue. */
export interface HedgedShortInput {
  sellVenue: Venue;
  underlying: string;
  kind: OptionKind;
  spot: number;
  strike: number;
  tauYears: number;
  /** The short venue's mark IV (fraction); null → implied from `sellPrice`. */
  vol: number | null;
  sellPrice: number;
  hedgePrice: number;
  /** Both legs' fees per contract. */
  feesPerContract: number;
  /** Settlement-level gap per contract (`Signal.indexGapUsdc`, row 129): off the edge, not a capital outlay. */
  levelGapPerContract?: number;
  contracts: number;
  /** Total capital across both venues: the hedge is paid for first, the rest margins the short. */
  capital: number;
}

/**
 * Where the short venue liquidates: equity (deposit + n·(sell − mark)) below n·maintenance. `sigmas` is
 * the distance in one-σ moves to expiry, |ln(level/spot)| / (IV·√T); `touchProb` the chance spot reaches
 * the level before expiry, 2·N(−sigmas) (driftless lognormal, reflection) — thin-tailed, so real gap
 * and jump risk is larger; `endProb` the chance it ends beyond it, N(−sigmas).
 */
export type Liquidation = { spot: number; sigmas: number; touchProb: number; endProb: number } | { none: true } | { belowNow: true };

export interface HedgedShortPlan {
  model: 'hypercall' | 'derive_standard';
  vol: number;
  /** One σ move to expiry as a fraction of spot: IV·√T. */
  sigmaMove: number;
  mark: number;
  /** Requirements per contract, mark excluded (the mark is in equity). */
  imPerContract: number;
  mmPerContract: number;
  edgePerContract: number;
  /** Hedge premium + fees + the short's IM net of its sale credit. */
  capitalPerContract: number;
  maxContracts: number;
  /** Capital left on the short venue after paying for the hedge. */
  shortVenueDeposit: number;
  liquidationNow: Liquidation;
  /** 24 h before expiry (or now, if closer), same IV. */
  liquidationLastDay: Liquidation;
  /** Now, at the mark IV + 20 vol points. */
  liquidationVolUp: Liquidation;
}

/**
 * Sizing and liquidation for a short hedged on another venue. The short venue never sees the hedge
 * (separate accounts), so a move against the short is margined on its own until money is moved.
 * Hypercall shorts use its portfolio model; every other venue Derive's standard rule (row 108).
 */
export function planHedgedShort(p: HedgedShortInput): HedgedShortPlan | null {
  if (!(p.spot > 0 && p.strike > 0 && p.tauYears > 0 && p.sellPrice > 0 && p.hedgePrice >= 0 && p.contracts >= 0)) return null;
  const vol =
    p.vol != null && p.vol > 0
      ? p.vol
      : impliedVol(p.sellPrice, { forward: p.spot * Math.exp(RATE * p.tauYears), strike: p.strike, tauYears: p.tauYears, discountFactor: Math.exp(-RATE * p.tauYears), kind: p.kind });
  if (vol == null || !(vol > 0)) return null;
  const model = p.sellVenue === 'hypercall' ? 'hypercall' : 'derive_standard';
  const req = (s: number, t: number, v: number) => {
    if (model === 'hypercall') {
      const m = hypercallShortMargin({ spot: s, strike: p.strike, kind: p.kind, tauYears: t, vol: v });
      return { im: m.imUsd, mm: m.mmUsd };
    }
    const mark = markValue(p.kind, s, p.strike, t, v);
    return {
      im: standardShortInitialMargin(p.underlying, p.kind, s, p.strike, mark) - mark,
      mm: standardShortMaintenanceMargin(p.underlying, p.kind, s, p.strike, mark) - mark,
    };
  };
  const mark = markValue(p.kind, p.spot, p.strike, p.tauYears, vol);
  const { im, mm } = req(p.spot, p.tauYears, vol);
  const credit = p.sellPrice - mark;
  const capitalPerContract = im - credit + p.hedgePrice + p.feesPerContract;
  const n = p.contracts;
  const deposit = p.capital - n * (p.hedgePrice + p.feesPerContract);
  const sigmaMove = vol * Math.sqrt(p.tauYears);
  const liquidation = (t: number, v: number): Liquidation => {
    const ok = (s: number) => deposit + n * (p.sellPrice - markValue(p.kind, s, p.strike, t, v)) >= n * req(s, t, v).mm;
    if (n <= 0) return { none: true };
    if (!ok(p.spot)) return { belowNow: true };
    // Puts lose as spot falls, calls as it rises; bisect between spot and a far bound.
    let [safe, bad] = p.kind === 'put' ? [p.spot, p.spot * 0.01] : [p.spot, p.spot * 20];
    if (ok(bad)) return { none: true };
    for (let i = 0; i < 60; i++) {
      const m = (safe + bad) / 2;
      if (ok(m)) safe = m;
      else bad = m;
    }
    const sigmas = Math.abs(Math.log(safe / p.spot)) / sigmaMove;
    return { spot: safe, sigmas, touchProb: Math.min(1, 2 * normCdf(-sigmas)), endProb: normCdf(-sigmas) };
  };
  return {
    model,
    vol,
    sigmaMove,
    mark,
    imPerContract: im,
    mmPerContract: mm,
    edgePerContract: p.sellPrice - p.hedgePrice - p.feesPerContract - (p.levelGapPerContract ?? 0),
    capitalPerContract,
    maxContracts: capitalPerContract > 0 ? Math.max(0, Math.floor(p.capital / capitalPerContract)) : 0,
    shortVenueDeposit: deposit,
    liquidationNow: liquidation(p.tauYears, vol),
    liquidationLastDay: liquidation(Math.min(p.tauYears, 24 / 8760), vol),
    liquidationVolUp: liquidation(p.tauYears, vol + 0.2),
  };
}

/**
 * The most contracts whose liquidation (now, at the mark IV) sits at least `sigmas` one-σ moves from spot.
 * More contracts on the same capital pull the level toward spot, so the count is found by bisection.
 */
export function contractsForSigmas(p: Omit<HedgedShortInput, 'contracts'>, sigmas: number): number {
  const far = (n: number) => {
    const l = planHedgedShort({ ...p, contracts: n })?.liquidationNow;
    return l != null && ('none' in l || ('sigmas' in l && l.sigmas >= sigmas));
  };
  let lo = 0;
  let hi = Math.max(1, planHedgedShort({ ...p, contracts: 0 })?.maxContracts ?? 0);
  if (far(hi)) return hi;
  while (hi - lo > 1) {
    const m = Math.floor((lo + hi) / 2);
    if (far(m)) lo = m;
    else hi = m;
  }
  return lo;
}
