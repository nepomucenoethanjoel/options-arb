import type { OptionKind, Venue } from '../types';
import { settlementQuote } from '../venueSpecs';
import { bsPrice } from './bs';

/**
 * Part of exit − entry that comes from the two legs settling on different price levels: the short leg's value at
 * its own venue's level minus its value at the level the hedge settles on, same vol, no discounting. Floored at
 * 0 — a level gap that flatters the trade is basis risk, never edge (rows 106, 129).
 */
export function levelGapUsdc(p: { kind: OptionKind; strike: number; tauYears: number; vol: number; buyLevel: number; sellLevel: number }): number {
  const at = (forward: number) => bsPrice({ forward, strike: p.strike, tauYears: p.tauYears, vol: p.vol, discountFactor: 1, kind: p.kind });
  return Math.max(0, at(p.sellLevel) - at(p.buyLevel));
}

/**
 * Buy venue's settlement level ÷ sell venue's when one settles on a USDT price and the other on a USD price
 * (row 129); null when both settle on the same quote currency or the rate is unknown. `usdtUsd` = USD per USDT.
 */
export function usdtLevelRatio(buy: Venue, sell: Venue, underlying: string, usdtUsd: number | null | undefined): number | null {
  if (usdtUsd == null || !(usdtUsd > 0)) return null;
  const b = settlementQuote(buy, underlying);
  const s = settlementQuote(sell, underlying);
  if (b === s) return null;
  return s === 'USDT' ? usdtUsd : 1 / usdtUsd;
}
