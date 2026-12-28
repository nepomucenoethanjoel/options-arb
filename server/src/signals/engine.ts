import {
  bsPrice,
  honestTotalNetUsdc,
  impliedVol,
  levelGapUsdc,
  usdtLevelRatio,
  NON_EXECUTABLE_FLAGS,
  VENUE_ORDER,
  VENUE_SPECS,
  isHeadlineProfitable,
  settlementWindowHours,
  yearsBetween,
  type MatchRow,
  type OptionQuote,
  type PairAlternative,
  type Signal,
  type Venue,
} from '@options-arb/shared';
import { feeModels, type VenueFeeModel } from './fees';
import { capitalDragUsd, pairCapitalUsd } from './margin';
import { bestOliveClip, oliveCapacityCap, oliveExecutionImpact, type OliveCustody } from './olive';

export interface SignalConfig {
  ivSpreadThresholdVols: number;
  minBookSize: number;
  maxRelBookWidth: number;
  nearExpiryDays: number;
  /** Quotes older than this are flagged stale. */
  staleQuoteMs: number;
  deriveTakerFeeBps: number;
  oliveFeeNotionalBps: number;
  oliveFeePremiumPct: number;
  solanaFeeUsdc: number;
  capitalBorrowRateApr: number;
  /** No drag on trades expiring within this many days (row 127); unset = 0, every trade is charged. */
  capitalFreeDays?: number;
  /** What the drag is charged on: 'margin' (long premium + the short's initial margin, row 108) or 'collateral'
   *  (full collateral on every pair). Unset = 'collateral', the basis of the recorded golden cycle. */
  capitalBasis?: 'margin' | 'collateral';
  /** USD per USDT (usdtRate.ts); unset or null = the USD/USDT settlement gap is not priced (row 129). */
  usdtUsd?: number | null;
  /** Hypercall taker + settlement fee, bp of notional; unset = the published 6.5 (row 38). */
  hypercallFeeBps?: number;
  /** Per-pool available liquidity in USD (fallback estimate). Each call locks
   * 1 underlying of pool collateral, each put locks K USDC — the pool is the
   * binding size constraint, not the Derive book. Superseded per-kind by
   * `poolCustodyByAsset` when live custody balances are available. */
  poolLiquidityUsdByAsset: Record<string, number>;
  /** Live per-custody pool capacity from the market file's on-chain snapshot
   *  (null = unknown for that asset). Calls cap by free underlying custody
   *  (units — each locks 1 underlying); puts by free USDC (each locks K).
   *  `owned` values flag rows whose execution would push the custody past
   *  90% utilization, where the convex borrow curve moves the pricing rate;
   *  `tokenCurve`/`usdcCurve` (the published borrowRateCurve nodes) let the
   *  engine PRICE that movement instead of only warning about it. */
  poolCustodyByAsset: Record<string, OliveCustody>;
  /** Extra venue fee models (new venues); Derive/Olive come from the fields above. */
  extraFeeModels?: Partial<Record<Venue, VenueFeeModel>>;
}

/**
 * Burst-persistence gate: only rows a user could actually capture are worth
 * charting at 1/min. LP-only directions (writing to the Olive pool is an LP
 * role) drop to the 10-min full-sweep floor.
 */
export function isPersistWorthy(s: Signal): boolean {
  return (
    (s.isOpportunity || s.isProfitable) &&
    s.maxExecutableSize != null &&
    s.maxExecutableSize > 0 &&
    !s.flags.includes('direction_limited')
  );
}

function round(v: number | null, dp: number): number | null {
  if (v == null || !Number.isFinite(v)) return null;
  const f = Math.pow(10, dp);
  return Math.round(v * f) / f;
}

const positive = (v: number | null | undefined): number | null => (v != null && v > 0 ? v : null);
const isAmm = (venue: Venue) => VENUE_SPECS[venue].quoteKind === 'amm_synthetic';

/**
 * Turn matched rows into signals with a held-to-expiry profit estimate.
 *
 * Framing: both legs are European options on the same underlying and the
 * same expiry, so their payoffs converge at expiry. Buying the cheap venue
 * and selling the rich venue therefore locks in the price difference — less
 * fees, less the carry drag of full collateral, and excluding settlement-
 * basis risk between the venues' settlement prices (quantified, not
 * subtracted). Cross-venue legs are NOT risk-equivalent before expiry
 * (collateralized AMM vs margin venue); the UI surfaces those caveats.
 *
 * Every ordered venue pair on a row is a candidate when it is
 * vol-consistent (sell-venue IV ≥ buy-venue IV). The row's signal is the
 * best candidate: user-shortable sell venue first, then clean books, then
 * the honest clip total. Remaining candidates ride along as `alternatives`.
 *
 * Exception: a single-maker quote whose PRICE crosses another venue's book
 * (maker bid > book ask, or book bid > maker ask) is a candidate even when the
 * mark IVs point the other way — a maker venue's IV is its oracle (Hypercall:
 * Deribit's), not the vol implied by the maker's own quote (row 84). Those
 * pairs carry `iv_inverted` and become the row's signal only when they are
 * headline-profitable and beat every vol-consistent one (row 84). Up to two net-positive single-maker
 * pairs beyond the top three alternatives (iv_inverted ones, and ones ranked
 * last for a book flag) always ride along: the maker-quote alert lane reads
 * them there. Every other route netting > 0 goes in the server-only `moreRoutes`
 * (row 111): on a 10-venue contract a lasting gap can rank 5th.
 */
export function computeSignals(
  rows: MatchRow[],
  cfg: SignalConfig,
  now: number,
  spotByUnderlying: Record<string, number | null> = {},
): Signal[] {
  const fees = { ...feeModels(cfg), ...cfg.extraFeeModels };
  const signals: Signal[] = [];
  for (const row of rows) {
    const best = signalForRow(row, cfg, fees, now, spotByUnderlying);
    if (best) signals.push(best);
  }
  return sortSignals(signals);
}

/**
 * computeSignals with a turn of the event loop every `chunk` contracts: the same signals in the
 * same order, without one underlying's pricing holding up API requests and venue replies for seconds.
 */
export async function computeSignalsYielding(
  rows: MatchRow[],
  cfg: SignalConfig,
  now: number,
  spotByUnderlying: Record<string, number | null> = {},
  yieldFn: () => Promise<void>,
  chunk = 250,
): Promise<Signal[]> {
  const fees = { ...feeModels(cfg), ...cfg.extraFeeModels };
  const signals: Signal[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && i % chunk === 0) await yieldFn();
    const best = signalForRow(rows[i]!, cfg, fees, now, spotByUnderlying);
    if (best) signals.push(best);
  }
  return sortSignals(signals);
}

function signalForRow(
  row: MatchRow,
  cfg: SignalConfig,
  fees: Partial<Record<Venue, VenueFeeModel>>,
  now: number,
  spotByUnderlying: Record<string, number | null>,
): Signal | null {
  const indexMedian = rowIndexMedian(row);
  const venues = VENUE_ORDER.filter((v) => {
    const q = row.legs[v]?.quote;
    return q?.iv && fees[v] && (!isAmm(v) || q.mark);
  });
  const candidates: Signal[] = [];
  const inverted: Signal[] = [];
  for (const buy of venues) {
    for (const sell of venues) {
      if (buy === sell) continue;
      const bq = row.legs[buy]!.quote!;
      const sq = row.legs[sell]!.quote!;
      // Vol-consistent direction only; a tie buys the AMM / sells the book
      // (the original two-venue rule: spread ≥ 0 → buy Olive).
      if (sq.iv! < bq.iv! || (sq.iv === bq.iv && isAmm(sell))) {
        if (crossesSingleMaker(buy, bq, sell, sq)) inverted.push(evaluatePair(row, buy, sell, cfg, fees, now, spotByUnderlying, indexMedian, true));
        continue;
      }
      candidates.push(evaluatePair(row, buy, sell, cfg, fees, now, spotByUnderlying, indexMedian));
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort(comparePairs);
  // The price decides, not the mark IVs: an inverted route that pays more than the best vol-consistent one is the
  // row's trade. Left as an alternative it was missing from the profit table, the KPI and the stored history.
  const top = inverted.filter(isHeadlineProfitable).sort(comparePairs)[0];
  if (top && comparePairs(top, candidates[0]!) < 0) {
    // Displacing a profitable threshold opportunity must not drop the contract from the digest.
    if (candidates[0]!.isOpportunity && candidates[0]!.isProfitable) top.isOpportunity = true;
    inverted.splice(inverted.indexOf(top), 1);
    candidates.unshift(top);
  }
  const [best, ...rest] = candidates;
  const makerExtras = [...rest.slice(3), ...inverted]
    .filter((c) => c.flags.includes(MAKER_FLAG) && (c.netAfterCapitalUsdc ?? 0) > 0)
    .sort((a, b) => (honestTotalNetUsdc(b) ?? -Infinity) - (honestTotalNetUsdc(a) ?? -Infinity))
    .slice(0, 2);
  const alternatives = [...rest.slice(0, 3), ...makerExtras];
  if (alternatives.length > 0) best.alternatives = alternatives.map(toAlternative);
  const kept = new Set(alternatives);
  const more = [...rest.slice(3), ...inverted].filter((c) => !kept.has(c) && (c.netAfterCapitalUsdc ?? 0) > 0 && (c.totalNetUsdc ?? 0) > 0);
  if (more.length > 0) best.moreRoutes = more.map(toAlternative);
  return best;
}

function sortSignals(signals: Signal[]): Signal[] {
  signals.sort(
    (a, b) =>
      (b.isOpportunity ? 1 : 0) - (a.isOpportunity ? 1 : 0) ||
      (b.isProfitable ? 1 : 0) - (a.isProfitable ? 1 : 0) ||
      b.score - a.score,
  );
  return signals;
}

const MAKER_FLAG = 'single_maker';

/** A single-maker leg whose executable price crosses the other leg's book. */
function crossesSingleMaker(buy: Venue, bq: OptionQuote, sell: Venue, sq: OptionQuote): boolean {
  if (isAmm(buy) || isAmm(sell)) return false;
  if (!bq.flags?.includes(MAKER_FLAG) && !sq.flags?.includes(MAKER_FLAG)) return false;
  const bid = positive(sq.bid);
  const ask = positive(bq.ask);
  return bid != null && ask != null && bid > ask;
}

function comparePairs(a: Signal, b: Signal): number {
  const limited = (s: Signal) => (s.flags.includes('direction_limited') ? 1 : 0);
  const blocked = (s: Signal) => (s.flags.some((f) => NON_EXECUTABLE_FLAGS.has(f)) ? 1 : 0);
  const honest = (s: Signal) => honestTotalNetUsdc(s) ?? -Infinity;
  return (
    limited(a) - limited(b) ||
    blocked(a) - blocked(b) ||
    honest(b) - honest(a) ||
    (b.netAfterCapitalUsdc ?? -Infinity) - (a.netAfterCapitalUsdc ?? -Infinity) ||
    (b.ivSpreadVols ?? 0) - (a.ivSpreadVols ?? 0)
  );
}

function toAlternative(s: Signal): PairAlternative {
  return {
    buyVenue: s.buyVenue!,
    sellVenue: s.sellVenue!,
    ivSpreadVols: s.ivSpreadVols,
    entryPriceUsdc: s.entryPriceUsdc,
    exitPriceUsdc: s.exitPriceUsdc,
    netAfterCapitalUsdc: s.netAfterCapitalUsdc,
    maxExecutableSize: s.maxExecutableSize,
    totalNetUsdc: s.totalNetUsdc,
    honestTotalNetUsdc: honestTotalNetUsdc(s),
    capitalUsdc: s.capitalUsdc ?? null,
    roiApyPct: s.roiApyPct,
    settlementBasisUsdc: s.settlementBasisUsdc,
    flags: s.flags,
  };
}

/**
 * A traded leg whose venue index sits more than INDEX_DRIFT from the median index of the venues quoting
 * this contract (at least three). Left out: Olive (wrapper legs price off token units) and Coincall, whose
 * `underlyingPrice` is the expiry's forward (+0.1% at 0.5 d, +2.7% at 283 d on BTC, 2026-12-15). Informational
 * (row 110): the quotes are executable, but the gap is the index's and closes when it catches up — Gate's
 * options index sat ~0.9% under its own spot and futures index for ~30 min on 2026-12-14.
 */
export const INDEX_DRIFT = 0.005;
const NOT_SPOT_INDEX: ReadonlySet<Venue> = new Set<Venue>(['olive', 'coincall']);

export function indexDrifted(row: MatchRow, venue: Venue, median: number | null = rowIndexMedian(row)): boolean {
  if (NOT_SPOT_INDEX.has(venue)) return false;
  const own = row.legs[venue]?.quote?.indexPrice;
  if (own == null || !(own > 0) || median == null) return false;
  return Math.abs(own / median - 1) > INDEX_DRIFT;
}

/** Median spot index over the contract's venues (at least three), computed once per contract. */
function rowIndexMedian(row: MatchRow): number | null {
  const all = VENUE_ORDER.filter((v) => !NOT_SPOT_INDEX.has(v))
    .map((v) => row.legs[v]?.quote?.indexPrice)
    .filter((x): x is number => x != null && x > 0)
    .sort((a, b) => a - b);
  if (all.length < 3) return null;
  const mid = all.length / 2;
  return all.length % 2 ? all[Math.floor(mid)]! : (all[mid - 1]! + all[mid]!) / 2;
}

function evaluatePair(
  row: MatchRow,
  buy: Venue,
  sell: Venue,
  cfg: SignalConfig,
  fees: Partial<Record<Venue, VenueFeeModel>>,
  now: number,
  spotByUnderlying: Record<string, number | null>,
  indexMedian: number | null,
  ivInverted = false,
): Signal {
  const bq = row.legs[buy]!.quote!;
  const sq = row.legs[sell]!.quote!;
  const pair = VENUE_ORDER.filter((v) => v === buy || v === sell);
  const flags: string[] = [];
  const flag = (f: string) => {
    if (!flags.includes(f)) flags.push(f);
  };
  if (pair.some(isAmm)) flag('amm_pool_depth_unknown');
  // Admitted on price alone (crossesSingleMaker): the mark-IV spread below is negative.
  if (ivInverted) flag('iv_inverted');

  // ── Book-venue liquidity gating (each non-AMM leg, on the side it trades) ──
  // The buy leg lifts its venue's ask and the sell leg hits the other's bid, so each leg is judged on
  // that side and its size only: an RFQ maker's bid with no usable ask fills at the bid (row 108).
  // wide_book is informational — the pair is priced at the executable touch, and a dislocated
  // book is price_distortion's job (mid vs mark).
  for (const v of pair) {
    if (isAmm(v)) continue;
    const q = row.legs[v]!.quote!;
    const bid = positive(q.bid);
    const ask = positive(q.ask);
    const [touch, touchSize] = v === buy ? [ask, q.askSize] : [bid, q.bidSize];
    if (touch == null) {
      flag(bid != null || ask != null ? 'one_sided' : 'no_book');
      continue;
    }
    if (VENUE_SPECS[v].sizeUnpublished) flag('size_unknown');
    else if ((touchSize ?? 0) < cfg.minBookSize) flag('thin_book');
    if (bid != null && ask != null && (ask - bid) / ((ask + bid) / 2) > cfg.maxRelBookWidth) flag('wide_book');
  }
  if (pair.some((v) => indexDrifted(row, v, indexMedian))) flag('index_drift');
  for (const v of pair) {
    if (!isAmm(v) && row.legs[v]!.quote!.ts < now - cfg.staleQuoteMs) flag('stale');
  }
  for (const v of pair) for (const f of row.legs[v]!.quote!.flags ?? []) flag(f);
  // Informational: the legs pay out in different assets (USDC / USDT / the
  // coin itself) — convergence holds in USD terms only at those rates.
  if (VENUE_SPECS[buy].settlementAsset(row.kind, row.underlying) !== VENUE_SPECS[sell].settlementAsset(row.kind, row.underlying)) {
    flag('settlement_asset_mismatch');
  }

  // ── IV spread (sell − buy: ≥ 0 by construction, except iv_inverted pairs) ──
  const spreadVols = (sq.iv! - bq.iv!) * 100;
  const spreadBps = ((sq.iv! - bq.iv!) / sq.iv!) * 10_000;
  if (!VENUE_SPECS[sell].canSell(row.underlying)) {
    // e.g. Olive: writing fresh shorts to the pool is an LP role.
    flag('direction_limited');
  }

  // ── Time / near-expiry / venue trading cutoffs ──────────────────────────
  const tau = yearsBetween(now, row.expiryTs);
  const tteDays = tau * 365;
  if (tteDays < cfg.nearExpiryDays) flag('near_expiry');
  if (pair.some((v) => row.expiryTs - now < VENUE_SPECS[v].tradingCutoffMs)) flag('trading_cutoff');

  // Reference leg for spot / greeks / mark checks: the first book leg in
  // venue order (Derive when present), else the buy leg.
  const refVenue = pair.find((v) => !isAmm(v)) ?? buy;
  const rq = row.legs[refVenue]!.quote!;
  const otherQ = refVenue === buy ? sq : bq;
  const spot = rq.indexPrice ?? spotByUnderlying[row.underlying] ?? rq.forward ?? null;

  // ── Executable prices: buy at the ask (AMM: its premium), sell at the bid ─
  const takePrice = (v: Venue, q: OptionQuote) => (isAmm(v) ? q.mark : positive(q.ask) ?? q.mark ?? null);
  const hitPrice = (v: Venue, q: OptionQuote) => (isAmm(v) ? q.mark : positive(q.bid) ?? q.mark ?? null);
  const buyLegPrice = takePrice(buy, bq);
  const sellLegPrice = hitPrice(sell, sq);

  // ── Costs (per contract; fixed per-order costs at the clip total) ──────
  const feeNotional = spot ?? row.strike;
  let costsUsdc = 0;
  for (const v of pair) {
    const legPrice = v === buy ? buyLegPrice : sellLegPrice;
    costsUsdc += fees[v]!.perContract({
      legPrice,
      notional: feeNotional,
      underlying: row.underlying,
      kind: row.kind,
      strike: row.strike,
      tteDays,
      side: v === buy ? 'buy' : 'sell',
    });
  }
  const orderFees = (total: number) => pair.reduce((t, v) => t - fees[v]!.perOrder, total);

  // Full collateral (call: 1 underlying, put: K USDC) for the whole tenor.
  // Conservative by design: the arbitrageur's own capital is the premium +
  // the short leg's margin, but the full-collateral drag is charged on every
  // pair — understating attractiveness rather than overstating it.
  const collateral = row.kind === 'call' ? (spot ?? row.strike) : row.strike;
  // The drag's base (row 108): a hedged pair locks the long premium plus the short's initial margin,
  // never more than full collateral on the short.
  const capitalUsdc =
    cfg.capitalBasis === 'margin' && spot != null && spot > 0 && sellLegPrice != null
      ? pairCapitalUsd(sell, buyLegPrice, collateral, {
          underlying: row.underlying, kind: row.kind, spot, strike: row.strike, mark: sellLegPrice, tauYears: tau, vol: sq.iv ?? null,
        })
      : collateral;
  const capitalCostUsdc = capitalDragUsd(capitalUsdc, cfg.capitalBorrowRateApr, tau, cfg.capitalFreeDays);

  // ── Profit estimate: executable prices, held-to-expiry convergence ──────
  // Mismatched legs (different strike or expiry — interpolated / offset
  // matches) never converge at expiry: the vol spread stays meaningful, the
  // profit estimate does not.
  const mismatchedLegs = pair.some(
    (v) => (row.legs[v]!.strikeOffset ?? 0) !== 0 || (row.legs[v]!.expiryOffsetDays ?? 0) !== 0,
  );
  if (mismatchedLegs) flag('mismatched_legs');
  const entryPrice = mismatchedLegs ? null : buyLegPrice;
  const exitPrice = mismatchedLegs ? null : sellLegPrice;
  const grossEdgeUsdc = entryPrice != null && exitPrice != null ? exitPrice - entryPrice : null;
  // A wrapper_basis leg settles on a different underlying (OKX/Paradex gold vs the XAUT token, a
  // future-settled Derive leg), so each price embeds its own index level and part of exit − entry is
  // the index gap, not edge. The sell leg repriced at the buy leg's level (its own implied vol, no
  // discounting) gives the edge on one underlying; the difference comes off every net figure. The
  // level is each venue's forward when both publish one, else its index — but a futures-settled leg's
  // level is always its future: its index is display only, 60 points under the future on US500 (row 129).
  // Never added: a gap that flatters the trade is basis risk, not edge.
  let indexGapUsdc: number | null = null;
  if (flags.includes('wrapper_basis') && entryPrice != null && exitPrice != null && tau > 0) {
    const forwards = positive(bq.forward) != null && positive(sq.forward) != null;
    const level = (v: Venue, q: OptionQuote) =>
      forwards || VENUE_SPECS[v].settlesOnFuture?.(row.underlying) ? positive(q.forward) : positive(q.indexPrice);
    const buyLevel = level(buy, bq);
    const sellLevel = level(sell, sq);
    if (buyLevel != null && sellLevel != null) {
      const base = { kind: row.kind, strike: row.strike, tauYears: tau };
      // A bid under intrinsic has no implied vol: the leg's quoted IV stands in.
      const vol = impliedVol(exitPrice, { ...base, discountFactor: 1, forward: sellLevel }) ?? sq.iv!;
      indexGapUsdc = levelGapUsdc({ ...base, vol, buyLevel, sellLevel });
    }
  } else if (entryPrice != null && exitPrice != null && tau > 0) {
    // Same coin, but one venue settles on its USDT price and the other on its USD price (row 129). The gap is
    // the measured USDT rate, not the legs' own indices: those are read seconds apart, a noise as large as the
    // gap. Quoted IV, no solve: this runs on every BTC/ETH pair of every cycle.
    const ratio = usdtLevelRatio(buy, sell, row.underlying, cfg.usdtUsd);
    const sellLevel = positive(sq.forward) ?? positive(bq.forward) ?? positive(spot);
    if (ratio != null && sellLevel != null) {
      indexGapUsdc = levelGapUsdc({ kind: row.kind, strike: row.strike, tauYears: tau, vol: sq.iv!, buyLevel: sellLevel * ratio, sellLevel });
    }
  }
  const netEdgeUsdc = grossEdgeUsdc != null ? grossEdgeUsdc - (indexGapUsdc ?? 0) - costsUsdc : null;
  const netAfterCapitalUsdc = netEdgeUsdc != null ? netEdgeUsdc - capitalCostUsdc : null;

  // Size cap: the binding book touch on each non-AMM leg (lifting the buy
  // venue's ask, hitting the sell venue's bid), then Olive's pool capacity.
  let bookSize: number | null = null;
  let anyBookLeg = false;
  let missingSide = false;
  for (const v of pair) {
    if (isAmm(v)) continue;
    anyBookLeg = true;
    const q = row.legs[v]!.quote!;
    const side = v === buy ? (positive(q.ask) != null ? q.askSize ?? 0 : null) : positive(q.bid) != null ? q.bidSize ?? 0 : null;
    // An unpublished size is unknown, not zero.
    if (side == null || VENUE_SPECS[v].sizeUnpublished) missingSide = true;
    else bookSize = bookSize == null ? side : Math.min(bookSize, side);
  }
  if (!anyBookLeg || missingSide) bookSize = null;

  const custody = pair.includes('olive') ? cfg.poolCustodyByAsset[row.underlying] : undefined;
  let maxExecutableSize = mismatchedLegs ? null : bookSize;
  if (!mismatchedLegs && bookSize != null && pair.includes('olive')) {
    const { cap, estimated } = oliveCapacityCap({
      kind: row.kind,
      strike: row.strike,
      collateral,
      custody,
      poolLiquidityUsd: cfg.poolLiquidityUsdByAsset[row.underlying],
    });
    if (cap != null && cap < bookSize) {
      maxExecutableSize = cap;
      flag('pool_capacity_capped');
      if (estimated) flag('pool_capacity_estimated');
    }
  }

  let expectedEntryUsdc: number | null = null;
  let expectedNetAfterCapitalUsdc: number | null = null;
  let expectedTotalNetUsdc: number | null = null;
  // The fill model prices from the oracle vol; an Olive quote's IV carries the surface markup standing there.
  const oracleVol = bq.iv! / (1 + (bq.oliveSurfaceMarkup ?? 0));
  if (custody != null && maxExecutableSize != null && maxExecutableSize > 0) {
    const impact = oliveExecutionImpact({
      kind: row.kind,
      strike: row.strike,
      size: maxExecutableSize,
      custody,
      priceFill:
        buy === 'olive' && !mismatchedLegs
          ? { spot, vol: oracleVol, tauYears: tau, quotedMark: bq.mark ?? 0, entryPrice, nowSec: now / 1000, expiresAtSec: row.expiryTs / 1000 }
          : null,
    });
    if (impact.movesRate) flag('execution_moves_rate');
    if (impact.vwapEntry != null && entryPrice != null) {
      expectedEntryUsdc = impact.vwapEntry;
      if (netAfterCapitalUsdc != null) {
        expectedNetAfterCapitalUsdc = netAfterCapitalUsdc - (impact.vwapEntry - entryPrice);
        expectedTotalNetUsdc = orderFees(expectedNetAfterCapitalUsdc * maxExecutableSize);
      }
    }
  }
  // Own impact grows with size: when the full clip is priced, search smaller
  // clips with the same fill model (only where a contract nets positive at the quote).
  let bestClip: ReturnType<typeof bestOliveClip> = null;
  if (expectedTotalNetUsdc != null && custody != null && netAfterCapitalUsdc != null && netAfterCapitalUsdc > 0 && entryPrice != null) {
    const priced = (size: number): number | null => {
      const { vwapEntry } = oliveExecutionImpact({
        kind: row.kind,
        strike: row.strike,
        size,
        custody,
        priceFill: { spot, vol: oracleVol, tauYears: tau, quotedMark: bq.mark ?? 0, entryPrice, nowSec: now / 1000, expiresAtSec: row.expiryTs / 1000 },
      });
      return vwapEntry != null ? orderFees((netAfterCapitalUsdc - (vwapEntry - entryPrice)) * size) : null;
    };
    bestClip = bestOliveClip(priced, maxExecutableSize!);
  }
  // Buying from Olive without a priced fill only has the quote-based total,
  // which assumes the rate stays put — mark it so headlines don't trust it.
  if (
    buy === 'olive' &&
    expectedTotalNetUsdc == null &&
    maxExecutableSize != null &&
    maxExecutableSize > 0 &&
    netAfterCapitalUsdc != null
  ) {
    flag('fill_model_skipped');
  }
  const totalNetUsdc =
    maxExecutableSize != null && maxExecutableSize > 0 && netAfterCapitalUsdc != null
      ? orderFees(netAfterCapitalUsdc * maxExecutableSize)
      : null;

  // Annualized ROI on the locked collateral — comparable across expiries.
  const roiApyPct =
    netAfterCapitalUsdc != null && capitalUsdc > 0 && tau > 0 ? (netAfterCapitalUsdc / capitalUsdc) / tau * 100 : null;

  // ~1σ settlement basis risk: |delta|·S·σ·sqrt(window / 1yr) per unit, the
  // window being the longer of the two venues' settlement averaging windows.
  const windowHours = Math.max(...pair.map((v) => settlementWindowHours(v, row.underlying)));
  const delta = rq.greeks?.delta;
  const settlementBasisUsdc =
    typeof delta === 'number' && Number.isFinite(delta) && spot != null
      ? Math.abs(delta) * spot * rq.iv! * Math.sqrt(windowHours / (365 * 24))
      : null;

  // Brief §3.2 cross-check, calibrated live on Derive: book MARKS are model-
  // consistent (BS at their IV ≈ mark, verified to $0.09 RMS), so the
  // reference mark repriced at the other venue's vol isolates the pure vol
  // gap (≈ vega×Δσ), while MID − MARK isolates book dislocation — where
  // wide-book "edges" come from.
  const refBid = positive(rq.bid);
  const refAsk = positive(rq.ask);
  const refMark = rq.mark ?? null;
  const refMid = refBid != null && refAsk != null ? (refBid + refAsk) / 2 : refMark;
  let syntheticCrossCheckUsdc: number | null = null;
  let crossCheckDeviationUsdc: number | null = null;
  const bookVsMarkUsdc = refMid != null && refMark != null ? refMid - refMark : null;
  if (refMark != null && tau > 0) {
    const forward = rq.forward ?? spot;
    const df = rq.discountFactor ?? 1;
    if (forward != null && forward > 0) {
      // Informational: mark repriced at the OTHER venue's vol and the
      // vega-linear residual. A large deviation is expected whenever the vol
      // gap is wide (second-order vol effects) — NOT a data problem.
      const reprice = bsPrice({ forward, strike: row.strike, tauYears: tau, vol: otherQ.iv!, discountFactor: df, kind: row.kind });
      syntheticCrossCheckUsdc = refMark - reprice;
      const vega = rq.greeks?.vega;
      if (typeof vega === 'number' && Number.isFinite(vega)) {
        // Vega is per 1 vol POINT; the IV gap is a fraction — × 100 so both
        // sides are in $ per full-vol unit.
        crossCheckDeviationUsdc = syntheticCrossCheckUsdc - vega * 100 * (rq.iv! - otherQ.iv!);
      }
      // The actual consistency test: the mark repriced at its OWN quoted IV.
      // Live audits put this at $0.06-0.21 RMS — flag only real breakage.
      const selfReprice = bsPrice({ forward, strike: row.strike, tauYears: tau, vol: rq.iv!, discountFactor: df, kind: row.kind });
      if (Math.abs(refMark - selfReprice) > Math.max(0.3, 0.05 * Math.abs(refMark))) flag('iv_mark_inconsistent');
    }
  }
  // Dislocated book: the reference leg's mid sits far off its own mark. Informational (row 108) — the
  // prices are still executable; a quote far off the model is often the mispricing itself.
  if (bookVsMarkUsdc != null && grossEdgeUsdc != null) {
    if (Math.abs(bookVsMarkUsdc) > Math.max(1.0, 0.5 * Math.abs(grossEdgeUsdc))) flag('price_distortion');
  }

  // ── Ranking: USDC-native ────────────────────────────────────────────────
  const executable = !flags.some((f) => NON_EXECUTABLE_FLAGS.has(f));
  const base = totalNetUsdc ?? netAfterCapitalUsdc ?? Math.abs(spreadVols);
  const score = base * (executable ? 1 : 0.4);

  return {
    pairKey: row.pairKey,
    underlying: row.underlying,
    expiryDate: row.expiryDate,
    expiryTs: row.expiryTs,
    strike: row.strike,
    kind: row.kind,
    ivSpreadVols: round(spreadVols, 2),
    ivSpreadBps: round(spreadBps, 1),
    entryPriceUsdc: round(entryPrice, 4),
    exitPriceUsdc: round(exitPrice, 4),
    edgeUsdc: round(grossEdgeUsdc, 4),
    ...(indexGapUsdc != null ? { indexGapUsdc: round(indexGapUsdc, 4) } : {}),
    netEdgeUsdc: round(netEdgeUsdc, 4),
    netAfterCapitalUsdc: round(netAfterCapitalUsdc, 4),
    costsUsdc: round(costsUsdc, 4) ?? 0,
    capitalCostUsdc: round(capitalCostUsdc, 4) ?? 0,
    capitalUsdc: round(capitalUsdc, 2),
    maxExecutableSize: maxExecutableSize != null ? round(maxExecutableSize, 4) : null,
    totalNetUsdc: round(totalNetUsdc, 2),
    expectedEntryUsdc: round(expectedEntryUsdc, 4),
    expectedNetAfterCapitalUsdc: round(expectedNetAfterCapitalUsdc, 4),
    expectedTotalNetUsdc: round(expectedTotalNetUsdc, 2),
    ...(bestClip
      ? {
          bestClipSize: round(bestClip.bestSize, 4),
          bestClipExpectedTotalUsdc: round(bestClip.bestTotal, 2),
          maxProfitableSize: bestClip.maxProfitableSize != null ? round(bestClip.maxProfitableSize, 4) : null,
        }
      : {}),
    roiApyPct: round(roiApyPct, 2),
    settlementBasisUsdc: round(settlementBasisUsdc, 4),
    syntheticCrossCheckUsdc: round(syntheticCrossCheckUsdc, 4),
    crossCheckDeviationUsdc: round(crossCheckDeviationUsdc, 4),
    bookVsMarkUsdc: round(bookVsMarkUsdc, 4),
    score: round(score, 2) ?? 0,
    isOpportunity: executable && spreadVols >= cfg.ivSpreadThresholdVols, // ≥ 0 but for iv_inverted pairs
    isProfitable: netAfterCapitalUsdc != null && netAfterCapitalUsdc > 0,
    buyVenue: buy,
    sellVenue: sell,
    flags,
    ts: now,
  };
}
