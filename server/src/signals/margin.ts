import type { OptionKind, Venue } from '@options-arb/shared';
import { hypercallShortMargin } from './hypercallMargin';

/**
 * Initial margin for ONE short option, USD — what a hedged pair actually locks on the short leg
 * (DATA_SOURCES row 108). Derive's published standard margin (docs reference/standard-margin,
 * standard-margin-parameters.md, read 2026-12-13), per contract with the mark as a positive cost:
 *   call: max(maxSpotReqCall − OTM/S, minSpotReqCall)·S + mark,   OTM = max(0, K − S)
 *   put:  max((maxSpotReqPut − OTM/S)·S, maxStrikeReqPut·K) + mark, OTM = max(0, S − K)
 * Hypercall shorts use its own portfolio model (row 83). Derive's tables list no catch-all
 * group, so an asset they don't name (ANT, the stocks Olive wraps, …) takes the strictest
 * documented group (WTI); venues without a readable margin page use Derive's rule for the asset.
 */
interface SpotStrikeReq {
  /** max_spot_req (call and put) */
  maxSpot: number;
  /** min_spot_req_call / max_strike_req_put */
  floor: number;
}

const GROUPS: ReadonlyArray<readonly [assets: readonly string[], req: SpotStrikeReq]> = [
  [['BTC', 'ETH', 'XAUT'], { maxSpot: 0.15, floor: 0.13 }],
  [['SOL'], { maxSpot: 0.24, floor: 0.18 }],
  [['HYPE', 'XRP'], { maxSpot: 0.3, floor: 0.25 }],
  [['ZEC', 'ADA', 'CC', 'LIT', 'PUMP', 'VVV'], { maxSpot: 0.35, floor: 0.3 }],
  [['NVDA'], { maxSpot: 0.325, floor: 0.275 }],
  [['US500', 'US100'], { maxSpot: 0.2, floor: 0.15 }],
  [['WTI'], { maxSpot: 0.375, floor: 0.325 }],
];
const STRICTEST: SpotStrikeReq = { maxSpot: 0.375, floor: 0.325 };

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
