import type { OliveFixedRateSide } from './math/olive';
import type { OliveDemandSurface } from './math/oliveSurface';

export type OptionKind = 'call' | 'put';
/** Every venue the app knows; which are polled is config (VENUES). */
export type Venue = 'derive' | 'olive' | 'coincall' | 'hypercall' | 'callput' | 'deribit' | 'okx' | 'gate' | 'paradex' | 'aevo' | 'bybit' | 'binance';

export const MS_PER_YEAR = 365 * 24 * 60 * 60 * 1000;

/** A single listed option contract on a venue. */
export interface OptionInstrument {
  venue: Venue;
  /** Venue-native instrument name, e.g. `ETH-20261030-2900-C`. */
  instrumentId: string;
  /** Normalized underlying ticker, e.g. `ETH`. */
  underlying: string;
  /** Expiry timestamp, ms UTC. */
  expiryTs: number;
  /** Expiry date `YYYYMMDD` (venue calendar day). */
  expiryDate: string;
  strike: number;
  kind: OptionKind;
}

export interface OptionGreeks {
  delta: number | null;
  gamma: number | null;
  vega: number | null;
  theta: number | null;
  rho: number | null;
}

/**
 * A quote for one option. `iv` is a fraction (0.55 = 55%).
 * `ivSource` distinguishes market-implied IV (Derive) from model vol
 * (Olive's EWMA realized-vol oracle) — the dashboard labels these differently.
 */
export interface OptionQuote {
  venue: Venue;
  instrumentId: string;
  ts: number;
  bid: number | null;
  bidSize: number | null;
  ask: number | null;
  askSize: number | null;
  mark: number | null;
  /** The venue's own model price, when it publishes one apart from its quotes
   *  (Hypercall `theoretical_price`). Informational: never an executable price. */
  theoreticalPrice?: number | null;
  /** Underlying index/spot price as seen by the venue, if published. */
  indexPrice?: number | null;
  iv: number | null;
  ivSource: 'market' | 'model';
  greeks?: OptionGreeks;
  forward?: number | null;
  discountFactor?: number | null;
  openInterest?: number | null;
  /** Where this quote came from, e.g. `derive:v3-rest`, `olive:synthetic-amm`. */
  source: string;
  /** Venue-level caveats carried into any signal using this quote (e.g. `single_maker`). */
  flags?: string[];
  /** Olive only: demand-surface markup standing at this point (iv = model vol × (1 + markup); row 99). */
  oliveSurfaceMarkup?: number;
}

export interface IVSurfacePoint {
  venue: Venue;
  underlying: string;
  expiryTs: number;
  strike: number;
  iv: number;
  forward: number | null;
  source: string;
}

/** Live per-underlying market context from a venue. */
export interface VenueMarketState {
  venue: Venue;
  underlying: string;
  spot: number | null;
  /** Olive only: per-asset EWMA realized vol (their BS pricing input). */
  modelVol?: number | null;
  /** Olive only: fixed rates used by their pricer (null = unknown, priced flat). */
  tokenRateApr?: number | null;
  usdcRateApr?: number | null;
  /**
   * Olive only: live fixed-rate exposure per custody side with its pool-owned
   * balance (display units). Pricing adds the fixed-rate premium for the
   * quote's tenor on top of the variable rates above (DATA_SOURCES row 78).
   */
  oliveFixedRate?: {
    token: (OliveFixedRateSide & { owned: number }) | null;
    usdc: (OliveFixedRateSide & { owned: number }) | null;
  } | null;
  /**
   * Olive only: the pool's demand surface (row 99) and what liquidity providers
   * hold per side in USD (calls: coin × spot, puts: USDC; pending escrow
   * excluded) — its depth basis. 'unavailable' = the account could not be read.
   */
  oliveDemandSurface?: {
    status: 'live' | 'unavailable';
    surface: OliveDemandSurface | null;
    heldUsd: { calls: number; puts: number } | null;
  } | null;
  /** Strike bounds if the venue enforces them (Olive ±1σ bands). */
  strikeBounds?: { lower: number | null; upper: number | null };
  ts: number;
  source: string;
  /** Set when values were derived heuristically or with unknown inputs. */
  caveats?: string[];
}

export type VenueHealthStatus = 'ok' | 'stale' | 'error' | 'unknown';

export interface VenueHealth {
  venue: Venue;
  /** Data path identifier, e.g. `derive:v3-rest`, `olive:onchain`. */
  source: string;
  status: VenueHealthStatus;
  lastSuccessTs: number | null;
  lastError: string | null;
  detail?: string;
}

export type MatchType = 'exact_match' | 'interpolated' | 'unmatched_no_counterpart';

export interface LegSnapshot {
  venue: Venue;
  instrumentId: string | null;
  quote: OptionQuote | null;
  /** Provenance/semantics note, e.g. `amm_synthetic`, `nearest_strike`. */
  note?: string;
  /** Strike offset vs this row's contract when matched to a different strike
   *  (interpolated match). Non-zero legs are NOT the same payoff. */
  strikeOffset?: number;
  /** Expiry offset in days vs this row's contract (matched within the
   *  ±tolerance window). Non-zero legs settle at different times. */
  expiryOffsetDays?: number;
}

/** One comparison row: the same economic contract across venues. */
export interface MatchRow {
  pairKey: string;
  underlying: string;
  expiryTs: number;
  expiryDate: string;
  strike: number;
  kind: OptionKind;
  matchType: MatchType;
  /** Why a counterpart was not found, e.g. `strike_out_of_olive_bounds`. */
  unmatchedReason?: string;
  /** One leg per venue that lists (or synthesizes) this contract. */
  legs: Partial<Record<Venue, LegSnapshot>>;
}

/** A venue's quote in the compact WS projection. */
export interface LiteQuote {
  iv: number | null;
  bid: number | null;
  ask: number | null;
  mark: number | null;
  /** Buy price after per-contract fees (ask + fee; AMM: mark + fee). Null: not buyable now (no ask, stale, cutoff). */
  buyEff?: number | null;
  /** Sell price after per-contract fees (bid − fee). Null: not sellable (no bid, stale, cutoff, users cannot short). */
  sellEff?: number | null;
  askSize?: number | null;
  bidSize?: number | null;
  /** Quote-level caveats (reference_venue, indicative_quote, single_maker, …), when any. */
  flags?: string[];
}

/** Compact row projection for the WS cycle push — everything the table/cards
 * render without nested quotes. Full detail lives behind GET /api/pair. */
export interface MatchRowLite {
  pairKey: string;
  underlying: string;
  expiryTs: number;
  expiryDate: string;
  strike: number;
  kind: OptionKind;
  matchType: MatchType;
  /** Every venue's quote summary for this contract. */
  venues: Partial<Record<Venue, LiteQuote>>;
  note?: string;
  unmatchedReason?: string;
}

/** A dated future (hedge leg for parity), USD per 1 coin. */
export interface FutureQuote {
  venue: Venue;
  instrumentId: string;
  underlying: string;
  expiryTs: number;
  bid: number | null;
  ask: number | null;
  mark: number | null;
  indexPrice: number | null;
  ts: number;
}

/**
 * Put-call parity across venues, hedged with a dated future at the same
 * expiry. Conversion: buy call + sell put + sell future → locks F − K.
 * Reversal: sell call + buy put + buy future → locks K − F. Prices are per
 * contract after per-contract fees.
 */
export interface ParitySignal {
  key: string;
  underlying: string;
  expiryTs: number;
  expiryDate: string;
  strike: number;
  strategy: 'conversion' | 'reversal';
  callVenue: Venue;
  /** Effective call price (buy: ask + fee; sell: bid − fee). */
  callPriceUsdc: number;
  putVenue: Venue;
  putPriceUsdc: number;
  futureVenue: Venue;
  futureId: string;
  /** Effective future price (sell: bid − fees; buy: ask + fees). */
  futurePriceUsdc: number;
  /** Locked payoff − net premium − collateral drag, per contract. */
  netPerUnitUsdc: number;
  capitalCostUsdc: number;
  /** Option-leg size (the future's size is not read); null when a leg publishes none. */
  size: number | null;
  totalNetUsdc: number | null;
  flags: string[];
  ts: number;
}

/** One side of the best-venue view: a venue's price for one contract. */
export interface BestVenueQuote {
  venue: Venue;
  /** Quoted price (ask to buy, bid to sell; AMM: synthesized mark). */
  price: number;
  /** Price after this venue's per-contract fees (ask + fee, bid − fee). */
  effectivePrice: number;
  /** The venue's IV for this contract (mark IV). */
  iv: number | null;
  /** Size at that price (null: not published / AMM). */
  size: number | null;
  /** Quote-level caveats (reference_venue, indicative_quote, single_maker, …). */
  flags: string[];
}

/** A runner-up venue pair for the same contract (compact). */
/**
 * A contract where a manual RFQ on one venue could complete a trade against a screen leg on another
 * (rfqCandidates.ts, row 125). Priced as if a maker filled at the RFQ venue's mark: never a quote,
 * never in a total or alert.
 */
export interface RfqCandidate {
  pairKey: string;
  underlying: string;
  expiryDate: string;
  expiryTs: number;
  strike: number;
  kind: OptionKind;
  rfqVenue: Venue;
  /** The side the owner would take on the RFQ venue. */
  rfqSide: 'buy' | 'sell';
  screenVenue: Venue;
  /** The screen touch the other leg trades at (sell: bid, buy: ask) and after its per-contract fee. */
  screenPrice: number;
  screenEff: number;
  screenSize: number | null;
  rfqBid: number | null;
  rfqAsk: number | null;
  rfqMark: number;
  /** The RFQ venue's own touch size on the owner's side, when it has a book. */
  rfqBookSize: number | null;
  /** Worst RFQ price that still clears after both fees and the capital drag (buy: most to pay; sell: least to take). */
  priceToBeat: number;
  /** How far the price to beat sits from the RFQ venue's mark in the owner's favour's direction (≥ 0: a fill at mark clears). */
  roomVsMarkUsdc: number;
  /** Net per contract if the maker fills at mark, after fees and capital drag. */
  netAtMarkUsdc: number;
  /** min(requested size, screen touch size). */
  tradeSize: number;
  /** netAtMark × tradeSize less both venues' per-order fees. */
  totalNetAtMarkUsdc: number;
  /** Capital the pair ties up per contract (the drag's base). */
  capitalUsdc: number;
  minContracts: number | null;
  minNotionalUsd: number | null;
  /** tradeSize meets the RFQ venue's minimum; null when the venue states none. */
  meetsMinimum: boolean | null;
  /** price: the RFQ venue's screen price does not clear; size: it clears but for less than the screen leg's size. */
  reason: 'price' | 'size';
  access: string;
}

/** A Derive book order far off its mark whose other side could be done by RFQ on Derive (rfqFlips.ts, row 128). An estimate, not a quote. */
/**
 * Why a flip is not alerted (row 128): under two single-leg RFQ fills in 48 h, another venue's mark that says it does
 * not pay, most nearby Derive strikes past their own mark too (the mark is off, not the order), or too little profit
 * at the size makers really filled.
 */
export type FlipWeakness = 'few_fills' | 'other_mark' | 'neighbours' | 'small_size';

export interface RfqFlip {
  pairKey: string;
  underlying: string;
  expiryDate: string;
  expiryTs: number;
  strike: number;
  kind: OptionKind;
  venue: 'derive';
  /** sell_book: buy by RFQ, sell into the high bid. buy_book: buy the low ask, sell by RFQ. */
  direction: 'sell_book' | 'buy_book';
  bookPrice: number;
  size: number;
  mark: number;
  /** The other venue's mark least in the flip's favour; null when no other venue marks the contract. */
  otherMark: { venue: Venue; mark: number } | null;
  /** Nearby Derive strikes (same expiry and type) with an order on this side, and how many are past their own mark. */
  neighbours: { past: number; quoted: number };
  /** Empty = strong enough to alert. */
  weak: FlipWeakness[];
  rfqPriceEst: number;
  /** fills: the worst recent single-leg RFQ fill of this contract, as a premium over mark. rough: a fixed 25% of mark. */
  evidence: 'fills' | 'rough';
  /** The contract's fills were looked up (a rough estimate without this may still change). */
  evidenceRead: boolean;
  fills: number;
  lastFillTs: number | null;
  /** RFQ price at which the flip nets zero after all fees (sell_book: most to pay; buy_book: least to take). */
  priceToBeat: number;
  /** After both legs' fees, at rfqPriceEst × size. */
  totalNetUsdc: number;
  /** What makers filled on this side in the last 48 h, up to the order's size, and the net on that much (null with no fill). */
  testedSize: number;
  testedNetUsdc: number | null;
  /** buy_book: Derive's best bid, where the option could be sold back if no maker answers. Null for sell_book or no bid. */
  exitPrice: number | null;
  /** Premium paid for the first leg, tied up until the second. */
  cashUsdc: number;
  /** Both orders' fixed fees, inside totalNetUsdc. */
  orderFeesUsdc: number;
  /** The best other venue where the same contract also beats the book order (held to expiry instead). */
  hedge: { venue: Venue; priceEff: number } | null;
}

/** One public RFQ / block fill leg (rfqPrints.ts, row 126). Anonymous: no wallet, account or tx hash is read into it. */
export interface RfqPrint {
  venue: 'derive' | 'okx';
  ts: number;
  underlying: string;
  instrumentId: string;
  /** The app's contract when the last cycle listed this instrument. */
  pairKey: string | null;
  /** The requester's (taker's) side. */
  side: 'buy' | 'sell';
  /** USD per 1 unit of the underlying (OKX inverse prices × spot when read). */
  price: number;
  /** Units of the underlying; null when the contract size is not known. */
  size: number | null;
  /** The venue's mark at the fill (Derive only). */
  mark: number | null;
  /** (price − mark) / mark: above zero, the requester paid over mark. */
  vsMark: number | null;
  /** Legs filled together in that RFQ / block. */
  legs: number;
  strategy?: string;
}

export interface RfqPrintSummary {
  venue: 'derive' | 'okx';
  underlying: string;
  count: number;
  buys: number;
  sells: number;
  /** Median (price − mark) / mark of requester buys / sells; null without marks. */
  medianBuyVsMark: number | null;
  medianSellVsMark: number | null;
  lastTs: number;
}

export interface PairAlternative {
  buyVenue: Venue;
  sellVenue: Venue;
  ivSpreadVols: number | null;
  entryPriceUsdc: number | null;
  exitPriceUsdc: number | null;
  netAfterCapitalUsdc: number | null;
  maxExecutableSize: number | null;
  totalNetUsdc: number | null;
  honestTotalNetUsdc: number | null;
  /** Capital the pair ties up per contract (see Signal.capitalUsdc). */
  capitalUsdc?: number | null;
  roiApyPct?: number | null;
  /** See Signal.settlementBasisUsdc. */
  settlementBasisUsdc?: number | null;
  flags: string[];
}

export interface Signal {
  pairKey: string;
  underlying: string;
  expiryDate: string;
  expiryTs: number;
  strike: number;
  kind: OptionKind;
  /** Sell-venue IV − buy-venue IV, in vol points (3.5 = 3.5%); ≥ 0 except on `iv_inverted` pairs. */
  ivSpreadVols: number | null;
  /** Relative spread vs the sell venue's IV, in bps. */
  ivSpreadBps: number | null;
  /** Executable entry price (cheap venue, what you pay) per unit, USDC. */
  entryPriceUsdc: number | null;
  /** Executable exit price (rich venue, what you receive) per unit, USDC. */
  exitPriceUsdc: number | null;
  /** Gross edge (exit − entry) per unit, USDC. Held-to-expiry framing:
   * both legs are European on the same underlying, so payoffs converge and
   * the price difference locks in (settlement basis aside). */
  edgeUsdc: number | null;
  /** Part of edgeUsdc that is the two legs' settlement-level gap — different underlyings (wrapper_basis) or a
   * USD price against a USDT one (row 129): the sell leg at its own level minus at the buy leg's, floored at 0.
   * Subtracted from netEdgeUsdc and everything after it. Null when the legs settle on one price. */
  indexGapUsdc?: number | null;
  /** Gross edge minus the index gap and round-trip fees/gas per unit, USDC. */
  netEdgeUsdc: number | null;
  /** Net edge minus full-collateral opportunity cost per unit, USDC. */
  netAfterCapitalUsdc: number | null;
  /** Round-trip costs (fees + gas) per unit, USDC. */
  costsUsdc: number;
  /** Opportunity cost of the locked capital, USDC per unit; 0 for trades expiring within CAPITAL_FREE_DAYS (row 127). */
  capitalCostUsdc: number;
  /** Capital the pair ties up per contract, USDC: the drag's base (CAPITAL_BASIS=margin: long premium + the
   * short's initial margin, capped at full collateral; else full collateral). roiApyPct is net ÷ this, annualized. */
  capitalUsdc?: number | null;
  /** Executable size: the binding book touch on each book leg (buy venue's
   * ask, sell venue's bid), capped by Olive pool capacity when Olive is a
   * leg (AMM depth beyond collateral is unknown — flagged). */
  maxExecutableSize: number | null;
  /** netAfterCapitalUsdc × maxExecutableSize — size-capped total estimate. */
  totalNetUsdc: number | null;
  /** Expected AVERAGE fill price when the clip's own size moves the pricing
   * rate along the pool's borrow curve (execution_moves_rate) — the quote
   * above understates what a full fill actually costs. Null when the model
   * doesn't apply (no curve/custody data, LP-only direction, mismatch). */
  expectedEntryUsdc: number | null;
  /** netAfterCapitalUsdc re-derived at expectedEntryUsdc, per unit. */
  expectedNetAfterCapitalUsdc: number | null;
  /** expectedNetAfterCapitalUsdc × size − order fee — the honest clip total. */
  expectedTotalNetUsdc: number | null;
  /** Buying from Olive: the clip size (≤ maxExecutableSize) with the highest
   * fill-model total — smaller clips move the pool rate less. Null when the
   * fill model did not price the row or nothing nets positive per contract. */
  bestClipSize?: number | null;
  /** Fill-model clip total at bestClipSize. */
  bestClipExpectedTotalUsdc?: number | null;
  /** Largest searched clip whose fill-model total is still > 0. */
  maxProfitableSize?: number | null;
  /** Net-after-capital ROI on Olive's locked collateral, annualized %. */
  roiApyPct: number | null;
  /** ~1σ settlement basis risk between the two venues' settlement prices, per unit, USDC. A risk figure, not a cost. */
  settlementBasisUsdc: number | null;
  /** Reference book leg's MARK minus that leg repriced at the other venue's
   * vol — the pure vol-gap measure (Derive marks are model-consistent; verified live). */
  syntheticCrossCheckUsdc: number | null;
  /** Cross-check minus its vega×Δσ expectation — large |values| flag
   * price distortion (stale/wide/deep-ITM books) rather than vol mispricing. */
  crossCheckDeviationUsdc: number | null;
  /** Reference book leg's MID minus its MARK — book dislocation from the model
   * curve. Large values mean the displayed edge is book noise, not vol mispricing. */
  bookVsMarkUsdc: number | null;
  /** USDC-native ranking score: size-capped net when size is known, else net per unit. */
  score: number;
  isOpportunity: boolean;
  /** True when netAfterCapitalUsdc > 0 — the profitability estimate. */
  isProfitable: boolean;
  /** Venue you buy on (pay its ask / AMM premium). */
  buyVenue: Venue | null;
  /** Venue you sell on (hit its bid). `direction_limited` when users can't short there. */
  sellVenue: Venue | null;
  /** Runner-up venue pairs for this contract, best first. */
  alternatives?: PairAlternative[];
  /** Server-only (row 111): every other route netting > 0 that `alternatives` leaves out, for the gap
   *  history, the lasting-gap lane and the size top-up. The scheduler strips it before the payload. */
  moreRoutes?: PairAlternative[];
  flags: string[];
  ts: number;
}

export interface VenueHealthSnapshot {
  /** One entry per polled venue. */
  venues: Partial<Record<Venue, VenueHealth>>;
  serverTime: number;
  pollIntervalMs: number;
  lastCycleMs: number | null;
  lastCycleDurationMs: number | null;
}

/**
 * Cross-asset KPI digest computed server-side once per cycle. Lets the
 * dashboard render the header, KPI strip and top clips without receiving
 * every underlying's signals (the WS push is per-underlying subscription).
 */
export interface SignalKpis {
  /** Top headline-profitable clips (see isHeadlineProfitable) in the
   *  two-leg-executable direction (buy Olive / sell Derive), by honest total. */
  topExecutable: Signal[];
  /** Top headline-profitable clips in any direction (the LP-only fallback headline). */
  topAny: Signal[];
  /** Headline-profitable rows in the executable direction. */
  executableProfitableCount: number;
  /** Profitable rows in LP-only directions (writing to the Olive pool). */
  lpOnlyProfitableCount: number;
  /** Rows currently flagged as threshold opportunities (either direction). */
  opportunitiesCount: number;
  /** Σ of each pool's BEST single executable clip — rows on the same
   *  underlying share custody collateral, so per-row totals can't be summed. */
  totalExecutableUsd: number;
  /** Closest-to-profitable executable-direction row (clean book), best net/contract. */
  closest: Signal | null;
}
