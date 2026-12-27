import { RFQ_SPECS, VENUE_ORDER, VENUE_SPECS, capitalDragUsd, levelGapUsdc, pairCapitalUsd, usdtLevelRatio, type MatchRow, type RfqCandidate, type Venue } from '@options-arb/shared';
import { effectivePrices } from './signals/bestVenue';
import type { VenueFeeModel } from './signals/fees';

const YEAR_MS = 365 * 86_400_000;
/** A screen leg on these is not a firm fill at its touch, or not the same underlying. */
const SCREEN_EXCLUDED = new Set(['reference_venue', 'indicative_quote', 'wrapper_basis']);
const positive = (v: number | null | undefined): number | null => (v != null && Number.isFinite(v) && v > 0 ? v : null);

export interface RfqContext {
  fees: Partial<Record<Venue, VenueFeeModel>>;
  spots: Record<string, number | null>;
  now: number;
  staleQuoteMs: number;
  capitalBorrowRateApr: number;
  /** No drag on trades expiring within this many days (row 127). */
  capitalFreeDays?: number;
  capitalBasis: 'margin' | 'collateral';
  /** USD per USDT; unset = the USD/USDT settlement gap is not priced (row 129). */
  usdtUsd?: number | null;
  /** Contracts the owner would trade. */
  size: number;
  /** Cushion per contract built into the price to beat, USDC. */
  minNetUsdc?: number;
  limit?: number;
}

/**
 * Manual-RFQ helper (row 125): for each contract, a leg the owner could RFQ on an RFQ venue (RFQ_SPECS) against a
 * leg executable now on another venue's screen, priced as if the maker filled at the RFQ venue's mark. The screen
 * leg uses `effectivePrices` (stale, cutoff, shortability, per-contract fee); the capital drag is the signal
 * engine's (`pairCapitalUsd` → `capitalDragUsd`). A route the RFQ venue's own screen already fills at size is left
 * to the profit table. Never a quote: the helper only says what price an RFQ would have to beat.
 */
export function findRfqCandidates(rows: Iterable<MatchRow>, ctx: RfqContext): RfqCandidate[] {
  const out: RfqCandidate[] = [];
  const minNet = ctx.minNetUsdc ?? 0;
  for (const row of rows) {
    if (row.expiryTs <= ctx.now) continue;
    const spot = ctx.spots[row.underlying] ?? null;
    const tau = (row.expiryTs - ctx.now) / YEAR_MS;
    const collateral = row.kind === 'call' ? (spot ?? row.strike) : row.strike;
    const pricing = { fees: ctx.fees, spot, now: ctx.now, staleQuoteMs: ctx.staleQuoteMs };
    const venues = VENUE_ORDER.filter((v) => {
      const leg = row.legs[v];
      return leg?.quote != null && (leg.strikeOffset ?? 0) === 0 && (leg.expiryOffsetDays ?? 0) === 0;
    });
    const eff = new Map(venues.map((v) => [v, effectivePrices(row, v, pricing)]));
    for (const rv of venues) {
      const spec = RFQ_SPECS[rv];
      const rq = row.legs[rv]!.quote!;
      const mark = positive(rq.mark);
      if (!spec || mark == null || rq.ts < ctx.now - ctx.staleQuoteMs) continue;
      if (row.expiryTs - ctx.now < VENUE_SPECS[rv].tradingCutoffMs || rq.flags?.includes('wrapper_basis')) continue;
      const fee = ctx.fees[rv];
      if (!fee) continue;
      const feeCtx = { notional: spot ?? row.strike, underlying: row.underlying, kind: row.kind, strike: row.strike, tteDays: tau * 365 };
      const rfqFee = (side: 'buy' | 'sell') => (spec.takerFee === 'zero' ? 0 : fee.perContract({ ...feeCtx, legPrice: mark, side }));
      const rfqOrderFee = spec.takerFee === 'zero' ? 0 : fee.perOrder;
      for (const sv of venues) {
        if (sv === rv) continue;
        const sspec = VENUE_SPECS[sv];
        if (sspec.quoteKind === 'amm_synthetic' || sspec.quoteKind === 'indicative') continue;
        const sq = row.legs[sv]!.quote!;
        if (sq.flags?.some((f) => SCREEN_EXCLUDED.has(f))) continue;
        const se = eff.get(sv)!;
        const re = eff.get(rv)!;
        for (const rfqSide of ['buy', 'sell'] as const) {
          if (rfqSide === 'sell' && !VENUE_SPECS[rv].canSell(row.underlying)) continue;
          const screenEff = rfqSide === 'buy' ? se.sellEff : se.buyEff;
          const screenPrice = positive(rfqSide === 'buy' ? sq.bid : sq.ask);
          if (screenEff == null || screenPrice == null) continue;
          const screenSize = sspec.sizeUnpublished ? null : ((rfqSide === 'buy' ? sq.bidSize : sq.askSize) ?? 0);
          if (screenSize === 0) continue;
          const [sellVenue, entry, shortMark, shortIv] =
            rfqSide === 'buy' ? [sv, mark, screenPrice, sq.iv] : [rv, screenPrice, mark, rq.iv];
          const capitalUsdc =
            ctx.capitalBasis === 'margin' && spot != null && spot > 0
              ? pairCapitalUsd(sellVenue, entry, collateral, {
                  underlying: row.underlying, kind: row.kind, spot, strike: row.strike, mark: shortMark, tauYears: tau, vol: shortIv ?? null,
                })
              : collateral;
          // The USD/USDT settlement gap (row 129) is a cost of the route, like the drag.
          const ratio = usdtLevelRatio(rfqSide === 'buy' ? rv : sv, sellVenue, row.underlying, ctx.usdtUsd);
          const gap =
            ratio != null && spot != null && spot > 0 && shortIv != null
              ? levelGapUsdc({ kind: row.kind, strike: row.strike, tauYears: tau, vol: shortIv, buyLevel: spot * ratio, sellLevel: spot })
              : 0;
          const drag = capitalDragUsd(capitalUsdc, ctx.capitalBorrowRateApr, tau, ctx.capitalFreeDays) + gap;
          const f = rfqFee(rfqSide);
          const netAtMark = rfqSide === 'buy' ? screenEff - (mark + f) - drag : mark - f - screenEff - drag;
          if (!(netAtMark > 0)) continue;
          const priceToBeat = rfqSide === 'buy' ? screenEff - f - drag - minNet : screenEff + f + drag + minNet;
          // The RFQ venue's own screen: a route it already fills at the screen leg's size is the profit table's.
          const rfqScreen = rfqSide === 'buy' ? re.buyEff : re.sellEff;
          const rfqBookSize = VENUE_SPECS[rv].sizeUnpublished ? null : ((rfqSide === 'buy' ? rq.askSize : rq.bidSize) ?? null);
          const clears = rfqScreen != null && (rfqSide === 'buy' ? rfqScreen + drag <= screenEff : rfqScreen - drag >= screenEff);
          if (clears && (screenSize == null || (rfqBookSize ?? 0) >= screenSize)) continue;
          const tradeSize = Math.min(ctx.size, screenSize ?? ctx.size);
          const totalNet = netAtMark * tradeSize - (ctx.fees[sv]?.perOrder ?? 0) - rfqOrderFee;
          if (!(totalNet > 0)) continue;
          const minContracts = spec.minContracts(row.underlying);
          const minNotionalUsd = spec.minNotionalUsd ?? null;
          const meetsMinimum =
            minContracts == null && minNotionalUsd == null
              ? null
              : (minContracts == null || tradeSize >= minContracts) && (minNotionalUsd == null || tradeSize * (spot ?? row.strike) >= minNotionalUsd);
          out.push({
            pairKey: row.pairKey, underlying: row.underlying, expiryDate: row.expiryDate, expiryTs: row.expiryTs, strike: row.strike, kind: row.kind,
            rfqVenue: rv, rfqSide, screenVenue: sv, screenPrice, screenEff: round(screenEff), screenSize,
            rfqBid: positive(rq.bid), rfqAsk: positive(rq.ask), rfqMark: mark, rfqBookSize,
            priceToBeat: round(priceToBeat), roomVsMarkUsdc: round(rfqSide === 'buy' ? priceToBeat - mark : mark - priceToBeat),
            netAtMarkUsdc: round(netAtMark), tradeSize,
            totalNetAtMarkUsdc: round(totalNet, 2),
            capitalUsdc: round(capitalUsdc, 2), minContracts, minNotionalUsd, meetsMinimum,
            reason: clears ? 'size' : 'price', access: spec.access,
          });
        }
      }
    }
  }
  out.sort((a, b) => b.totalNetAtMarkUsdc - a.totalNetAtMarkUsdc);
  return out.slice(0, ctx.limit ?? 200);
}

function round(v: number, dp = 4): number {
  const k = 10 ** dp;
  return Math.round(v * k) / k;
}
