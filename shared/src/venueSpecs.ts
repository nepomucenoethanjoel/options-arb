import type { OptionKind, Venue } from './types';

/** How a venue's quote becomes a fill. */
export type QuoteKind =
  /** Resting order book (bid/ask with sizes). */
  | 'book'
  /** Computed by us from the venue's pricing model (Olive AMM). */
  | 'amm_synthetic'
  /** Published mark ± spread, filled later by a keeper — not firm. */
  | 'indicative'
  /** Market-maker RFQ quotes with max sizes. */
  | 'rfq';

export type SettlementAsset = 'USDC' | 'USDT' | 'underlying';
export type SettlementQuote = 'USD' | 'USDT';

/**
 * Static per-venue facts the engines need. Every value here is a venue
 * assumption with a DATA_SOURCES.md row (§3.0 matrix); change it only with
 * new evidence.
 */
export interface VenueSpec {
  label: string;
  quoteKind: QuoteKind;
  /** Whether a user can open a SHORT on this venue for this underlying
   *  (false → selling there is an LP role; pairs flag direction_limited). */
  canSell(underlying: string): boolean;
  /** Quotes inside this window before expiry are not tradable (trading halt / request cutoff). */
  tradingCutoffMs: number;
  settlementAsset(kind: OptionKind, underlying: string): SettlementAsset;
  /** Settlement averaging window, hours (0 = single print); per underlying where the venue differs by product. */
  settlementWindowHours: number | ((underlying: string) => number);
  /** Quote currency of the price the venue settles on (row 129); unset = 'USD'. USDT prices sit a few bps from
   *  USD ones, so a USD × USDT pair pays that gap on the short leg. */
  settlementQuote?(underlying: string): SettlementQuote;
  /** The underlyings the venue settles on an assigned future, not on the spot index other venues use (row 95). */
  settlesOnFuture?(underlying: string): boolean;
  /** The venue publishes no quote size (vault-filled requests): pairs carry
   *  `size_unknown` instead of `thin_book`, and their size is null, not 0. */
  sizeUnpublished?: boolean;
  /** When the venue's stock-underlying options trade: 'always' where fills were seen outside the NYSE session
   *  (DATA_SOURCES row 107); otherwise the NYSE session only, the conservative default (row 64). */
  stockHours?: 'always' | 'us_equity';
}

const always = () => true;
const usdtFor = (is: (underlying: string) => boolean) => (underlying: string): SettlementQuote => (is(underlying) ? 'USDT' : 'USD');
const btcOrEth = (u: string) => u === 'BTC' || u === 'ETH';

/** Derive products settled on an assigned future (docs settlement.md, row 95). */
export const DERIVE_FUTURE_SETTLED: ReadonlySet<string> = new Set(['US500', 'US100', 'WTI']);

/** Derive's stock options settle on a short average at the 16:00 ET close: NVDA by its docs (2 min, row 95), the
 *  rest by their published prices, which match the close and not the 30-min average (row 130). */
const DERIVE_CLOSE_SETTLED: ReadonlySet<string> = new Set([
  'NVDA', 'ANT', 'TSLA', 'GOOGL', 'SNDK', 'AAPL', 'AMZN', 'META', 'MSTR', 'AMD', 'SPCX', 'SKHY',
]);

export const VENUE_SPECS: Record<Venue, VenueSpec> = {
  // Docs settlement.md (row 95): crypto 30-min TWAP of spot to 08:00 UTC; stocks a 2-min
  // spot TWAP (row 130) and WTI a 2-min futures VWAP; US500/US100 a 30-s VWAP of the assigned future.
  derive: {
    label: 'Derive',
    quoteKind: 'book',
    canSell: always,
    tradingCutoffMs: 0,
    settlementAsset: () => 'USDC',
    settlementWindowHours: (u) => (u === 'US500' || u === 'US100' ? 30 / 3600 : DERIVE_CLOSE_SETTLED.has(u) || u === 'WTI' ? 2 / 60 : 0.5),
    settlesOnFuture: (u) => DERIVE_FUTURE_SETTLED.has(u),
    // Docs say RWA markets run 23/5; the public trade history shows NVDA options filling every day and hour (row 107).
    stockHours: 'always',
  },
  // An Olive option can be opened only while its expiry is more than one day away (docs
  // open-option "must exceed one day"; DATA_SOURCES rows 6, 81). The app's Olive leg is always a buy.
  olive: { label: 'Olive', quoteKind: 'amm_synthetic', canSell: () => false, tradingCutoffMs: 24 * 3_600_000, settlementAsset: () => 'USDC', settlementWindowHours: 0 },
  // Delivery prices ran a median 11.5 bps over Deribit's on 60 expiries (row 129); its stock/ETF indices are in USD.
  coincall: {
    label: 'Coincall',
    quoteKind: 'book',
    canSell: always,
    tradingCutoffMs: 15 * 60_000,
    settlementAsset: () => 'USDT',
    settlementWindowHours: 0.5,
    settlementQuote: usdtFor((u) => u !== 'SPY' && u !== 'QQQ'),
  },
  // The owner's ANT legs filled on a Saturday (row 107).
  // Crypto settles on Hyperliquid's oracle, which follows the USDT price (row 129).
  hypercall: {
    label: 'Hypercall',
    quoteKind: 'rfq',
    canSell: always,
    tradingCutoffMs: 0,
    settlementAsset: () => 'USDC',
    settlementWindowHours: 0.5,
    settlementQuote: usdtFor(btcOrEth),
    stockHours: 'always',
  },
  callput: {
    label: 'Callput',
    quoteKind: 'indicative',
    canSell: always,
    tradingCutoffMs: 30 * 60_000,
    settlementAsset: (kind) => (kind === 'call' ? 'underlying' : 'USDC'),
    settlementWindowHours: 0.5,
    settlementQuote: usdtFor(btcOrEth),
    // The OLP vault fills whatever the keeper accepts; no size is published (rows 40, 86).
    sizeUnpublished: true,
  },
  // Tradeable since 2026-11-05 (row 48); REFERENCE_VENUES can make it reference-only.
  // BTC/ETH read from the inverse book (coin-settled); SOL from the USDC-linear book.
  deribit: {
    label: 'Deribit',
    quoteKind: 'book',
    canSell: always,
    tradingCutoffMs: 0,
    settlementAsset: (_kind, underlying) => (underlying === 'BTC' || underlying === 'ETH' ? 'underlying' : 'USDC'),
    settlementWindowHours: 0.5,
  },
  // Coin-margined BTC/ETH (settleCcy BTC/ETH); SOL, HYPE and gold (XAU) from the
  // USD-margined _UM families (settleCcy USD — treated as USDT, row 92). Settlement
  // averaging and any pre-expiry halt are not documented in what we could read:
  // 0.5 h is an assumption (row 56). Cutoff: a fill 20.5 min before the 2026-12-13 08:00 expiry and
  // none after (BTC/ETH dailies, row 108) — 20 min, the most the evidence allows.
  okx: {
    label: 'OKX',
    quoteKind: 'book',
    canSell: always,
    tradingCutoffMs: 20 * 60_000,
    settlementAsset: (_kind, underlying) => (underlying === 'BTC' || underlying === 'ETH' ? 'underlying' : 'USDT'),
    settlementWindowHours: 0.5,
  },
  // Cash-settled in USDC at 08:00 UTC on Aevo's spot index (docs, row 91). The
  // settlement averaging window and any pre-expiry halt are not documented: a
  // single print (largest basis estimate) and a 30 min cutoff are assumptions.
  aevo: { label: 'Aevo', quoteKind: 'book', canSell: always, tradingCutoffMs: 30 * 60_000, settlementAsset: () => 'USDC', settlementWindowHours: 0 },
  // USDT-margined (one {U}_USDT family per underlying). Settlement averaging 0.5 h is an assumption
  // (row 60); no cutoff — ETH dailies filled at 07:59:59 before the 2026-12-13 08:00 expiry (row 108).
  // Settle prices ran 8 bps over Deribit's (row 129); the CL oil index (WTI) is in USD.
  gate: {
    label: 'Gate',
    quoteKind: 'book',
    canSell: always,
    tradingCutoffMs: 0,
    settlementAsset: () => 'USDT',
    settlementWindowHours: 0.5,
    settlementQuote: usdtFor((u) => u !== 'WTI'),
  },
  // Dated options, cash-settled in USDC on a 30-min TWAP of Paradex's spot
  // oracle (docs). No pre-expiry halt is documented: 30 min is a
  // conservative assumption (DATA_SOURCES row 67). Stock options fill outside the NYSE session
  // (NVDA: Sat 2026-12-12, Sun 2026-12-13 — row 108).
  paradex: { label: 'Paradex', quoteKind: 'book', canSell: always, tradingCutoffMs: 30 * 60_000, settlementAsset: () => 'USDC', settlementWindowHours: 0.5, stockHours: 'always' },
  bybit: { label: 'Bybit', quoteKind: 'book', canSell: always, tradingCutoffMs: 0, settlementAsset: () => 'USDT', settlementWindowHours: 0.5 },
  binance: {
    label: 'Binance',
    quoteKind: 'book',
    canSell: (u) => u === 'BTC' || u === 'ETH',
    tradingCutoffMs: 0,
    settlementAsset: () => 'USDT',
    settlementWindowHours: 0.5,
  },
};

/**
 * A venue's RFQ / block facility, for the manual-RFQ helper only (rfqCandidates.ts, rows 124-125): the app
 * never sends an RFQ (no keys). Minimums are per leg, in contracts of the venue's own size; null = not stated.
 */
export interface RfqSpec {
  minContracts(underlying: string): number | null;
  /** Minimum absolute notional per RFQ, USD (OKX). */
  minNotionalUsd?: number;
  /** 'zero': the venue's docs charge RFQ takers nothing; 'book': the book fee model stands in (conservative). */
  takerFee: 'zero' | 'book';
  /** What the owner's account needs before it can request. */
  access: string;
}

export const RFQ_SPECS: Partial<Record<Venue, RfqSpec>> = {
  // docs RFQ v2 (2026-12-25): legs 1-10, no size floor stated; option taker fee 0% (venue-rules/fees).
  hypercall: { minContracts: () => null, takerFee: 'zero', access: 'RFQ v2: listed accounts during the rollout' },
  // docs rfq-create: quantity ≥ the largest leg's minimum block size (BTC 0.001, ETH 0.1, HYPE 1); fees page: RFQ takers 0%.
  paradex: {
    minContracts: (u) => ({ BTC: 0.001, ETH: 0.1, HYPE: 1 } as Record<string, number>)[u] ?? null,
    takerFee: 'zero',
    access: 'enable RFQ on the account first',
  },
  // docs trading/rfq state no RFQ minimum: "100 × minimum_amount" is the block-trade rule. Public single-leg RFQ fills go
  // down to 0.01 BTC, 0.1 ETH, 2 NVDA (2026-12-26, row 124).
  // RFQ fills pay the taker notional rate plus a $0.5 base per trade: the book model (+$0.5 per order) stands in.
  derive: {
    minContracts: () => null,
    takerFee: 'book',
    access: 'session key with trade:rfq for the asset',
  },
  // help "Building RFQs": absolute notional ≥ US$1,000 (one regional page says US$10,000); ≤ 15 legs.
  okx: { minContracts: () => null, minNotionalUsd: 1_000, takerFee: 'book', access: 'block trading on the account' },
  // Block RFQ: options blocks ≥ 25 BTC / 250 ETH (help-centre figures via search; the page refuses automated reads).
  deribit: {
    minContracts: (u) => (u === 'BTC' ? 25 : u === 'ETH' ? 250 : null),
    takerFee: 'book',
    access: 'API key with block_rfq scope',
  },
  // API docs list block-trade request endpoints; no minimum stated.
  coincall: { minContracts: () => null, takerFee: 'book', access: 'block-trade access on the account' },
};

/** A venue's settlement averaging window for one underlying, hours. */
export function settlementWindowHours(venue: Venue, underlying: string): number {
  const w = VENUE_SPECS[venue].settlementWindowHours;
  return typeof w === 'function' ? w(underlying) : w;
}

/**
 * The two venues take their settlement prices over different averaging windows, or one off a future: the same
 * contract can then pay two different amounts at expiry (row 130). Venues sharing a window print within a few
 * bps of each other (row 129).
 */
export function settlesApart(a: Venue, b: Venue, underlying: string): boolean {
  return (
    settlementWindowHours(a, underlying) !== settlementWindowHours(b, underlying) ||
    (VENUE_SPECS[a].settlesOnFuture?.(underlying) ?? false) !== (VENUE_SPECS[b].settlesOnFuture?.(underlying) ?? false)
  );
}

/** Quote currency of the price a venue settles one underlying on (row 129). */
export function settlementQuote(venue: Venue, underlying: string): SettlementQuote {
  return VENUE_SPECS[venue].settlementQuote?.(underlying) ?? 'USD';
}

/** Fixed venue order: deterministic pair enumeration and display. */
export const VENUE_ORDER: Venue[] = ['derive', 'olive', 'coincall', 'hypercall', 'callput', 'deribit', 'okx', 'gate', 'paradex', 'aevo', 'bybit', 'binance'];
