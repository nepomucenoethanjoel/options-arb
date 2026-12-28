import type { Venue } from '@options-arb/shared';

/** What a leg's fee depends on. */
export interface FeeContext {
  /** Premium this leg trades at, per contract (null when unknown). */
  legPrice: number | null;
  /** Notional base, per contract (spot, or strike when spot is unknown). */
  notional: number;
  underlying: string;
  kind: 'call' | 'put';
  strike: number;
  /** Days to expiry (some venues waive settlement fees on dailies). */
  tteDays: number;
  /** Which side of the pair this leg is: buy (open long) or sell (open short). */
  side: 'buy' | 'sell';
}

/**
 * One venue's trading costs. Every formula is a venue assumption with a
 * DATA_SOURCES.md matrix row — change it only with new evidence.
 */
export interface VenueFeeModel {
  /** Taker fee per contract for opening this leg, USDC. */
  perContract(ctx: FeeContext): number;
  /** Fixed cost per order/transaction (charged once per clip), USDC. */
  perOrder: number;
}

export interface FeeConfig {
  deriveTakerFeeBps: number;
  oliveFeeNotionalBps: number;
  oliveFeePremiumPct: number;
  solanaFeeUsdc: number;
  /** Callput keeper execution fee per request, USDC (CALLPUT_EXECUTION_FEE_ETH × ETH spot). */
  callputExecutionFeeUsdc?: number;
  /** Hypercall taker + settlement fee, bp of notional (HYPERCALL_FEE_BPS; 0 while waived). Unset = the published 6.5. */
  hypercallFeeBps?: number;
}

/** Callput keeper fee per request, ETH: both of the owner's 2026-09-27 requests
 *  paid exactly this, the cancelled one included (DATA_SOURCES row 85). */
export const CALLPUT_EXECUTION_FEE_ETH = 0.00006;
/** Used when no ETH spot is known: 0.00006 ETH at $4,000 — on the high side, so a
 *  missing spot never understates the cost. */
export const CALLPUT_EXECUTION_FEE_FALLBACK_USDC = 0.24;

/** Derive taker base fee, per ORDER regardless of size or number of fills — charged once per clip,
 *  not per contract. $0.50 until 2026-12-23 ~14:45 UTC, $0.10 since: docs trading-fees and public
 *  fills agree (DATA_SOURCES row 13). */
export const DERIVE_TAKER_ORDER_FEE_USDC = 0.1;

/** Fee models for the venues that can appear in a pair. */
export function feeModels(cfg: FeeConfig): Partial<Record<Venue, VenueFeeModel>> {
  return {
    // Derive (docs trading-fees, trade-verified 2026-12-28): $0.10 per ORDER +
    // min(0.03% × notional, 12.5% × premium). Notional ≈ qty × index.
    derive: {
      perContract: ({ legPrice, notional }) => {
        const fee = notional * (cfg.deriveTakerFeeBps / 10_000);
        return legPrice != null && legPrice > 0 ? Math.min(fee, legPrice * 0.125) : fee;
      },
      perOrder: DERIVE_TAKER_ORDER_FEE_USDC,
    },
    // Olive (docs option-fees, pool-admin config): min(bps × qty × ORACLE SPOT,
    // pct × premium) — 5 bp since 2026-10-21 (2.5 bp before; DATA_SOURCES rows 7, 77);
    // one Solana tx opens the whole clip.
    olive: {
      perContract: ({ legPrice, notional }) =>
        legPrice != null && legPrice > 0
          ? Math.min(notional * (cfg.oliveFeeNotionalBps / 10_000), legPrice * (cfg.oliveFeePremiumPct / 100))
          : 0,
      perOrder: cfg.solanaFeeUsdc,
    },
    // Coincall (fee page updated 2026-10-14 + contract specs): taker 0.03%
    // of index notional for BTC/ETH, 0.06% for altcoins, capped at 12.5% of
    // premium; held to expiry, a delivery fee of min(0.015% × index, 12.5% ×
    // intrinsic) applies except on dailies — estimated at today's intrinsic.
    coincall: {
      perContract: ({ legPrice, notional, underlying, kind, strike, tteDays }) => {
        const rate = underlying === 'BTC' || underlying === 'ETH' ? 0.0003 : 0.0006;
        const trade = legPrice != null && legPrice > 0 ? Math.min(notional * rate, legPrice * 0.125) : notional * rate;
        const intrinsic = Math.max(0, kind === 'call' ? notional - strike : strike - notional);
        const delivery = tteDays < 1 ? 0 : Math.min(notional * 0.00015, intrinsic * 0.125);
        return trade + delivery;
      },
      perOrder: 0,
    },
    // Hypercall (docs venue-rules/fees): the published schedule is 5 bps taker + 1.5 bps
    // settlement on index notional (base UNVERIFIED); waived today — the order ticket reads
    // "Fees 0%" (2026-12-13), so HYPERCALL_FEE_BPS defaults to 0 (rows 38, 108).
    hypercall: {
      perContract: ({ notional }) => (notional * (cfg.hypercallFeeBps ?? 6.5)) / 10_000,
      perOrder: 0,
    },
    // Deribit: taker 0.03% of underlying per contract —
    // taker_commission 0.0003 on every instrument (get_instruments, live
    // 2026-10-29) — capped at 12.5% of premium; delivery min(0.015% ×
    // index, 12.5% × intrinsic), none on dailies (cap + delivery: published
    // schedule, not API-verifiable — DATA_SOURCES row 47).
    deribit: {
      perContract: ({ legPrice, notional, kind, strike, tteDays }) => {
        const trade = legPrice != null && legPrice > 0 ? Math.min(notional * 0.0003, legPrice * 0.125) : notional * 0.0003;
        const intrinsic = Math.max(0, kind === 'call' ? notional - strike : strike - notional);
        const delivery = tteDays < 1 ? 0 : Math.min(notional * 0.00015, intrinsic * 0.125);
        return trade + delivery;
      },
      perOrder: 0,
    },
    // OKX (help center "Trading Fee Rules FAQ", updated 2026-09-09; cap 7% since
    // 2025-05-15): taker 0.03% of underlying notional, capped at 7% of premium;
    // exercise fee min(0.02% × notional, 7% × settlement value) on ITM options.
    // Dailies (non-Friday expiries) are exempt, but the context carries no
    // weekday, so it is charged on every expiry — conservative (row 55).
    okx: {
      perContract: ({ legPrice, notional, kind, strike }) => {
        const trade = legPrice != null && legPrice > 0 ? Math.min(notional * 0.0003, legPrice * 0.07) : notional * 0.0003;
        const intrinsic = Math.max(0, kind === 'call' ? notional - strike : strike - notional);
        return trade + Math.min(notional * 0.0002, intrinsic * 0.07);
      },
      perOrder: 0,
    },
    // Aevo (docs options-fees, read 2026-11-22): taker 0.05% of index notional,
    // capped at 12.5% of premium; settlement 0.015% of notional capped at 12.5%
    // of the payout on Friday expiries only — no weekday in the context, so it
    // is charged on every expiry (conservative, row 91).
    aevo: {
      perContract: ({ legPrice, notional, kind, strike }) => {
        const trade = legPrice != null && legPrice > 0 ? Math.min(notional * 0.0005, legPrice * 0.125) : notional * 0.0005;
        const intrinsic = Math.max(0, kind === 'call' ? notional - strike : strike - notional);
        return trade + Math.min(notional * 0.00015, intrinsic * 0.125);
      },
      perOrder: 0,
    },
    // Gate (per-contract fields on /options/contracts, live 2026-11-05 — the
    // formula reading is ours): taker_fee_rate 0.03% (BTC/ETH) / 0.05% (others)
    // of underlying notional, capped at price_limit_fee_rate 12.5% of premium;
    // settle_fee_rate 0.015% of notional capped at settle_limit_fee_rate 12.5%
    // of intrinsic, 0 on "day" contracts — charged on every expiry (the fee
    // context has no tag): conservative (row 59).
    gate: {
      perContract: ({ legPrice, notional, underlying, kind, strike }) => {
        const rate = underlying === 'BTC' || underlying === 'ETH' ? 0.0003 : 0.0005;
        const trade = legPrice != null && legPrice > 0 ? Math.min(notional * rate, legPrice * 0.125) : notional * rate;
        const intrinsic = Math.max(0, kind === 'call' ? notional - strike : strike - notional);
        return trade + Math.min(notional * 0.00015, intrinsic * 0.125);
      },
      perOrder: 0,
    },
    // Paradex (docs trading-fees; per-market fee_config): retail 0%, Pro / API
    // taker 0.01% — modelled at 0.01% of notional (the rate's base is not
    // stated) capped at 12.5% of premium; plus the 0.0075% delisting
    // settlement fee on ITM legs, which the docs do not rule out at expiry —
    // both conservative (row 66).
    paradex: {
      perContract: ({ legPrice, notional, kind, strike }) => {
        const trade = legPrice != null && legPrice > 0 ? Math.min(notional * 0.0001, legPrice * 0.125) : notional * 0.0001;
        const intrinsic = Math.max(0, kind === 'call' ? notional - strike : strike - notional);
        return trade + Math.min(notional * 0.000075, intrinsic);
      },
      perOrder: 0,
    },
    // Callput (docs fees): open-buy 6 bps, open-sell 3 bps, settle 2 bps of
    // notional, each capped at 12.5% of premium; plus the keeper's ETH
    // execution fee once per request (row 85).
    callput: {
      perContract: ({ legPrice, notional, side }) => {
        const cap = (bps: number) => {
          const f = notional * (bps / 10_000);
          return legPrice != null && legPrice > 0 ? Math.min(f, legPrice * 0.125) : f;
        };
        return cap(side === 'buy' ? 6 : 3) + cap(2);
      },
      perOrder: cfg.callputExecutionFeeUsdc ?? CALLPUT_EXECUTION_FEE_FALLBACK_USDC,
    },
  };
}
