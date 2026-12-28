// src/index.ts
import { join as join3 } from "node:path";

// src/config.ts
import "dotenv/config";
import { join } from "node:path";

// src/signals/fees.ts
var CALLPUT_EXECUTION_FEE_ETH = 6e-5;
var CALLPUT_EXECUTION_FEE_FALLBACK_USDC = 0.24;
var DERIVE_TAKER_ORDER_FEE_USDC = 0.1;
function feeModels(cfg) {
  return {
    // Derive (docs trading-fees, trade-verified 2026-12-28): $0.10 per ORDER +
    // min(0.03% × notional, 12.5% × premium). Notional ≈ qty × index.
    derive: {
      perContract: ({ legPrice, notional }) => {
        const fee = notional * (cfg.deriveTakerFeeBps / 1e4);
        return legPrice != null && legPrice > 0 ? Math.min(fee, legPrice * 0.125) : fee;
      },
      perOrder: DERIVE_TAKER_ORDER_FEE_USDC
    },
    // Olive (docs option-fees, pool-admin config): min(bps × qty × ORACLE SPOT,
    // pct × premium) — 5 bp since 2026-10-21 (2.5 bp before; DATA_SOURCES rows 7, 77);
    // one Solana tx opens the whole clip.
    olive: {
      perContract: ({ legPrice, notional }) => legPrice != null && legPrice > 0 ? Math.min(notional * (cfg.oliveFeeNotionalBps / 1e4), legPrice * (cfg.oliveFeePremiumPct / 100)) : 0,
      perOrder: cfg.solanaFeeUsdc
    },
    // Coincall (fee page updated 2026-10-14 + contract specs): taker 0.03%
    // of index notional for BTC/ETH, 0.06% for altcoins, capped at 12.5% of
    // premium; held to expiry, a delivery fee of min(0.015% × index, 12.5% ×
    // intrinsic) applies except on dailies — estimated at today's intrinsic.
    coincall: {
      perContract: ({ legPrice, notional, underlying, kind, strike, tteDays }) => {
        const rate = underlying === "BTC" || underlying === "ETH" ? 3e-4 : 6e-4;
        const trade = legPrice != null && legPrice > 0 ? Math.min(notional * rate, legPrice * 0.125) : notional * rate;
        const intrinsic = Math.max(0, kind === "call" ? notional - strike : strike - notional);
        const delivery = tteDays < 1 ? 0 : Math.min(notional * 15e-5, intrinsic * 0.125);
        return trade + delivery;
      },
      perOrder: 0
    },
    // Hypercall (docs venue-rules/fees): the published schedule is 5 bps taker + 1.5 bps
    // settlement on index notional (base UNVERIFIED); waived today — the order ticket reads
    // "Fees 0%" (2026-12-13), so HYPERCALL_FEE_BPS defaults to 0 (rows 38, 108).
    hypercall: {
      perContract: ({ notional }) => notional * (cfg.hypercallFeeBps ?? 6.5) / 1e4,
      perOrder: 0
    },
    // Deribit: taker 0.03% of underlying per contract —
    // taker_commission 0.0003 on every instrument (get_instruments, live
    // 2026-10-29) — capped at 12.5% of premium; delivery min(0.015% ×
    // index, 12.5% × intrinsic), none on dailies (cap + delivery: published
    // schedule, not API-verifiable — DATA_SOURCES row 47).
    deribit: {
      perContract: ({ legPrice, notional, kind, strike, tteDays }) => {
        const trade = legPrice != null && legPrice > 0 ? Math.min(notional * 3e-4, legPrice * 0.125) : notional * 3e-4;
        const intrinsic = Math.max(0, kind === "call" ? notional - strike : strike - notional);
        const delivery = tteDays < 1 ? 0 : Math.min(notional * 15e-5, intrinsic * 0.125);
        return trade + delivery;
      },
      perOrder: 0
    },
    // OKX (help center "Trading Fee Rules FAQ", updated 2026-09-09; cap 7% since
    // 2025-05-15): taker 0.03% of underlying notional, capped at 7% of premium;
    // exercise fee min(0.02% × notional, 7% × settlement value) on ITM options.
    // Dailies (non-Friday expiries) are exempt, but the context carries no
    // weekday, so it is charged on every expiry — conservative (row 55).
    okx: {
      perContract: ({ legPrice, notional, kind, strike }) => {
        const trade = legPrice != null && legPrice > 0 ? Math.min(notional * 3e-4, legPrice * 0.07) : notional * 3e-4;
        const intrinsic = Math.max(0, kind === "call" ? notional - strike : strike - notional);
        return trade + Math.min(notional * 2e-4, intrinsic * 0.07);
      },
      perOrder: 0
    },
    // Aevo (docs options-fees, read 2026-11-22): taker 0.05% of index notional,
    // capped at 12.5% of premium; settlement 0.015% of notional capped at 12.5%
    // of the payout on Friday expiries only — no weekday in the context, so it
    // is charged on every expiry (conservative, row 91).
    aevo: {
      perContract: ({ legPrice, notional, kind, strike }) => {
        const trade = legPrice != null && legPrice > 0 ? Math.min(notional * 5e-4, legPrice * 0.125) : notional * 5e-4;
        const intrinsic = Math.max(0, kind === "call" ? notional - strike : strike - notional);
        return trade + Math.min(notional * 15e-5, intrinsic * 0.125);
      },
      perOrder: 0
    },
    // Gate (per-contract fields on /options/contracts, live 2026-11-05 — the
    // formula reading is ours): taker_fee_rate 0.03% (BTC/ETH) / 0.05% (others)
    // of underlying notional, capped at price_limit_fee_rate 12.5% of premium;
    // settle_fee_rate 0.015% of notional capped at settle_limit_fee_rate 12.5%
    // of intrinsic, 0 on "day" contracts — charged on every expiry (the fee
    // context has no tag): conservative (row 59).
    gate: {
      perContract: ({ legPrice, notional, underlying, kind, strike }) => {
        const rate = underlying === "BTC" || underlying === "ETH" ? 3e-4 : 5e-4;
        const trade = legPrice != null && legPrice > 0 ? Math.min(notional * rate, legPrice * 0.125) : notional * rate;
        const intrinsic = Math.max(0, kind === "call" ? notional - strike : strike - notional);
        return trade + Math.min(notional * 15e-5, intrinsic * 0.125);
      },
      perOrder: 0
    },
    // Paradex (docs trading-fees; per-market fee_config): retail 0%, Pro / API
    // taker 0.01% — modelled at 0.01% of notional (the rate's base is not
    // stated) capped at 12.5% of premium; plus the 0.0075% delisting
    // settlement fee on ITM legs, which the docs do not rule out at expiry —
    // both conservative (row 66).
    paradex: {
      perContract: ({ legPrice, notional, kind, strike }) => {
        const trade = legPrice != null && legPrice > 0 ? Math.min(notional * 1e-4, legPrice * 0.125) : notional * 1e-4;
        const intrinsic = Math.max(0, kind === "call" ? notional - strike : strike - notional);
        return trade + Math.min(notional * 75e-6, intrinsic);
      },
      perOrder: 0
    },
    // Callput (docs fees): open-buy 6 bps, open-sell 3 bps, settle 2 bps of
    // notional, each capped at 12.5% of premium; plus the keeper's ETH
    // execution fee once per request (row 85).
    callput: {
      perContract: ({ legPrice, notional, side }) => {
        const cap = (bps) => {
          const f = notional * (bps / 1e4);
          return legPrice != null && legPrice > 0 ? Math.min(f, legPrice * 0.125) : f;
        };
        return cap(side === "buy" ? 6 : 3) + cap(2);
      },
      perOrder: cfg.callputExecutionFeeUsdc ?? CALLPUT_EXECUTION_FEE_FALLBACK_USDC
    }
  };
}

// src/priceAlerts.ts
function parsePriceAlerts(raw) {
  if (!raw) return [];
  const rules = [];
  for (const part of raw.split(",")) {
    const m = /^\s*([A-Za-z0-9]+)\s*(>=|<=)\s*([0-9]*\.?[0-9]+)\s*(?::(.*))?$/.exec(part);
    if (!m) continue;
    const level = Number(m[3]);
    if (!(level > 0)) continue;
    rules.push({ underlying: m[1].toUpperCase(), op: m[2], level, ...m[4]?.trim() ? { note: m[4].trim() } : {} });
  }
  return rules;
}
var ruleKey = (r) => `${r.underlying}${r.op}${r.level}`;
var PriceAlertWatcher = class {
  constructor(rules, rearmPct = 0.01) {
    this.rules = rules;
    this.rearmPct = rearmPct;
  }
  rules;
  rearmPct;
  fired = /* @__PURE__ */ new Set();
  /** Rules the spots cross now and that are armed; also re-arms rules the price has moved back from. */
  due(spots) {
    const hits = [];
    for (const rule of this.rules) {
      const spot = spots[rule.underlying];
      if (spot == null || !Number.isFinite(spot)) continue;
      const key = ruleKey(rule);
      const crossed = rule.op === ">=" ? spot >= rule.level : spot <= rule.level;
      const backOff = rule.op === ">=" ? spot < rule.level * (1 - this.rearmPct) : spot > rule.level * (1 + this.rearmPct);
      if (this.fired.has(key)) {
        if (backOff) this.fired.delete(key);
        continue;
      }
      if (crossed) hits.push({ key, rule, spot });
    }
    return hits;
  }
  /** Call after a notice was delivered: the rule stays quiet until it re-arms. */
  markFired(key) {
    this.fired.add(key);
  }
};
function formatPriceAlert(h) {
  const dir = h.rule.op === ">=" ? "at or above" : "at or below";
  const digits = h.spot >= 100 ? 2 : 4;
  return `\u{1F514} PRICE \u2014 ${h.rule.underlying} ${h.spot.toFixed(digits)} is ${dir} your ${h.rule.level} level${h.rule.note ? ` \xB7 ${h.rule.note}` : ""}`;
}

// src/config.ts
function str(name, def) {
  const v = process.env[name];
  return v != null && v.trim() !== "" ? v.trim() : def;
}
function num(name, def) {
  const v = process.env[name];
  if (v == null || v.trim() === "") return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
function bool(name, def) {
  const v = process.env[name];
  if (v == null || v.trim() === "") return def;
  return /^(1|true|yes|on)$/i.test(v.trim());
}
function jsonStringMap(name) {
  const out = {};
  try {
    const parsed = JSON.parse(process.env[name] ?? "{}");
    for (const [k, v] of Object.entries(parsed ?? {})) if (typeof v === "string" && v.trim() !== "") out[k.toUpperCase()] = v.trim().toUpperCase();
  } catch {
    console.warn(`[config] ${name}: not valid JSON \u2014 ignored`);
  }
  return out;
}
function list(name, def) {
  const v = process.env[name];
  if (v == null || v.trim() === "") return def;
  return v.split(",").map((s) => s.trim().toUpperCase()).filter((s) => s.length > 0);
}
var EXTRA_VENUES = ["coincall", "hypercall", "callput", "deribit", "okx", "gate", "paradex", "aevo"];
function extraVenueList() {
  const requested = list("VENUES", ["COINCALL", "HYPERCALL", "CALLPUT", "DERIBIT", "OKX", "GATE", "PARADEX", "AEVO"]).map((v) => v.toLowerCase());
  const known = requested.filter((v) => EXTRA_VENUES.includes(v));
  for (const v of requested) {
    if (!known.includes(v) && v !== "derive" && v !== "olive") console.warn(`[config] VENUES: no adapter for "${v}" \u2014 ignored`);
  }
  return known;
}
var DEFAULT_OLIVE_SYMBOL_MAP = {
  XAUT: "PAXG",
  SPY: "SPYX",
  QQQ: "QQQX",
  TSLA: "TSLAX",
  NVDA: "NVDAX",
  META: "METAX",
  GOOGL: "GOOGLX",
  AAPL: "AAPLX",
  AMZN: "AMZNX",
  MSFT: "MSFTX",
  COIN: "COINX",
  HOOD: "HOODX",
  CRCL: "CRCLX",
  MU: "MUX",
  SKHY: "SKHY",
  SPCX: "SPCXX",
  // Derive and Hypercall list ANT options; Olive's market is ANTX (row 93).
  ANT: "ANTX",
  // Paradex lists MSTR options (16:00 UTC); Olive's market is MSTRX (row 96).
  MSTR: "MSTRX"
};
function loadConfig() {
  let oliveVolOverrides = {};
  const raw = process.env.OLIVE_VOL_OVERRIDES;
  if (raw && raw.trim() !== "") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "number" && Number.isFinite(v)) oliveVolOverrides[k.toUpperCase()] = v;
        }
      }
    } catch {
    }
  }
  let oliveRateOverrides = {};
  const rawRates = process.env.OLIVE_RATE_OVERRIDES;
  if (rawRates && rawRates.trim() !== "") {
    try {
      const parsed = JSON.parse(rawRates);
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          const r = v;
          if (typeof r?.token === "number" && typeof r?.usdc === "number") {
            oliveRateOverrides[k.toUpperCase()] = { token: r.token, usdc: r.usdc };
          }
        }
      }
    } catch {
    }
  }
  let olivePoolLiquidityUsd = {};
  const rawLiq = process.env.OLIVE_POOL_LIQUIDITY_USD;
  if (rawLiq && rawLiq.trim() !== "") {
    try {
      const parsed = JSON.parse(rawLiq);
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "number" && Number.isFinite(v) && v > 0) olivePoolLiquidityUsd[k.toUpperCase()] = v;
        }
      }
    } catch {
    }
  }
  const bookSource = str("DERIVE_BOOK_SOURCE", "merge");
  const oliveMode = str("OLIVE_MODE", "auto");
  const extraVenues = extraVenueList();
  return {
    port: num("PORT", 8799),
    host: str("HOST", "127.0.0.1"),
    underlyings: list("UNDERLYINGS", ["SOL", "BTC", "ETH"]),
    pollIntervalMs: Math.max(5e3, num("POLL_INTERVAL_MS", 15e3)),
    extraVenues,
    referenceVenues: list("REFERENCE_VENUES", []).map((v) => v.toLowerCase()),
    venueChainTimeoutMs: Math.max(2e3, num("VENUE_CHAIN_TIMEOUT_MS", 12e3)),
    quietPollEvery: Math.max(1, Math.round(num("QUIET_POLL_EVERY", 4))),
    quietHoldMs: Math.max(0, num("QUIET_HOLD_MINUTES", 1440)) * 6e4,
    quietWarmupMs: Math.max(0, num("QUIET_WARMUP_MINUTES", 5)) * 6e4,
    olivePoolWatch: bool("OLIVE_POOL_WATCH", true),
    olivePoolSweepMs: Math.max(6e4, num("OLIVE_POOL_SWEEP_MS", 10 * 6e4)),
    olivePoolAlertUsd: num("OLIVE_POOL_ALERT_USD", 1e3),
    coincallBaseUrl: str("COINCALL_BASE_URL", "https://api.coincall.com"),
    hypercallBaseUrl: str("HYPERCALL_BASE_URL", "https://api.hypercall.xyz"),
    deribitBaseUrl: str("DERIBIT_BASE_URL", "https://www.deribit.com/api/v2"),
    okxBaseUrl: str("OKX_BASE_URL", "https://www.okx.com"),
    gateBaseUrl: str("GATE_BASE_URL", "https://api.gateio.ws/api/v4"),
    paradexBaseUrl: str("PARADEX_BASE_URL", "https://api.prod.paradex.trade/v1"),
    aevoBaseUrl: str("AEVO_BASE_URL", "https://api.aevo.xyz"),
    callputMinIntervalMs: Math.max(15e3, num("CALLPUT_MIN_INTERVAL_MS", 6e4)),
    callputFeedUrl: str("CALLPUT_FEED_URL", "https://app.callput.app/snapshots/base/market-data.json"),
    callputRecorder: bool("CALLPUT_RECORDER", extraVenues.includes("callput")),
    rfqPrints: bool("RFQ_PRINTS", true),
    flipAlertMinUsdc: num("FLIP_ALERT_MIN_USDC", 50),
    contractWatch: bool("CONTRACT_WATCH", extraVenues.includes("hypercall")),
    contractWatchMs: num("CONTRACT_WATCH_MS", 12e4),
    contractWatchSafeNonce: bool("CONTRACT_WATCH_SAFE_NONCE", true),
    listingWatch: bool("LISTING_WATCH", true),
    listingWatchVenues: list("LISTING_WATCH_VENUES", ["derive", "hypercall", "deribit", "okx", "gate"]).map((v) => v.toLowerCase()),
    listingWatchMs: Math.max(5 * 6e4, num("LISTING_WATCH_MS", 30 * 6e4)),
    volGapMinStrikes: Math.max(1, Math.round(num("VOL_GAP_MIN_STRIKES", 3))),
    volGapMinVols: num("VOL_GAP_MIN_VOLS", 15) / 100,
    volGapMinCrossPct: num("VOL_GAP_MIN_CROSS_PCT", 15) / 100,
    volGapSustainCycles: Math.max(1, Math.round(num("VOL_GAP_SUSTAIN_CYCLES", 4))),
    volGapCooldownMs: Math.max(6e4, num("VOL_GAP_COOLDOWN_MIN", 360) * 6e4),
    volGapMaxLogMoneyness: num("VOL_GAP_MAX_LOG_MONEYNESS", 0.15),
    hyperEvmRpcUrl: str("HYPEREVM_RPC_URL", "https://rpc.hyperliquid.xyz/evm"),
    callputRpcUrl: str("CALLPUT_RPC_URL", "https://base-rpc.publicnode.com"),
    callputRecorderPollMs: Math.max(5e3, num("CALLPUT_RECORDER_POLL_MS", 15e3)),
    deriveBaseUrl: str("DERIVE_BASE_URL", "https://api.derive.xyz/v3"),
    deriveLegacyUrl: str("DERIVE_LEGACY_URL", "https://api.lyra.finance"),
    deriveBookSource: bookSource === "v3" || bookSource === "legacy" ? bookSource : "merge",
    // 0 = scan every listed expiry (full-chain profit search). A cycle then
    // makes ~2 calls per expiry per asset through the rate limiter (~20-25s).
    deriveMaxExpiries: Math.max(0, Math.round(num("DERIVE_MAX_EXPIRIES", 0))),
    deriveTakerFeeBps: num("DERIVE_TAKER_FEE_BPS", 3),
    oliveApiBase: str("OLIVE_API_BASE", "https://olive.exchange/api/v1"),
    oliveApiKey: str("OLIVE_API_KEY", "options-arb-analytics"),
    oliveMode: oliveMode === "rest" || oliveMode === "onchain" ? oliveMode : "auto",
    oliveStaleMs: num("OLIVE_STALE_MS", 6e4),
    solanaRpcUrl: str("SOLANA_RPC_URL", "https://api.mainnet-beta.solana.com"),
    oliveTokenRateApr: num("OLIVE_TOKEN_RATE_APR", 0),
    oliveUsdcRateApr: num("OLIVE_USDC_RATE_APR", 0),
    oliveVolOverrides,
    oliveSymbolMap: { ...DEFAULT_OLIVE_SYMBOL_MAP, ...jsonStringMap("OLIVE_SYMBOL_MAP") },
    stockUnderlyings: list("STOCK_UNDERLYINGS", ["SPY", "QQQ", "TSLA", "NVDA", "META", "GOOGL", "AAPL", "AMZN", "MSFT", "COIN", "HOOD", "CRCL", "MU", "SKHY", "SPCX", "EWY", "PLTR", "SNDK", "DRAM", "MSTR", "LLY", "AMD", "NET", "NKE", "BB", "DELL"]),
    oliveRateOverrides,
    olivePoolLiquidityUsd,
    matchExpiryToleranceDays: Math.max(0, num("MATCH_EXPIRY_TOLERANCE_DAYS", 1)),
    matchMaxStrikeRelDist: num("MATCH_MAX_STRIKE_REL_DIST", 0.02),
    oliveMaxTenorDays: num("OLIVE_MAX_TENOR_DAYS", 365),
    oliveStrikeBoundSigmas: Math.max(1, num("OLIVE_STRIKE_BOUND_SIGMAS", 1)),
    oliveRealtimeEnabled: bool("OLIVE_REALTIME", true),
    oliveRealtimeUrl: str("OLIVE_REALTIME_URL", "wss://olive.exchange/socket.io/?EIO=4&transport=websocket"),
    oliveRealtimeSpotTriggerPct: Math.max(0, num("OLIVE_REALTIME_SPOT_TRIGGER_PCT", 1)),
    oliveRealtimeMaxSpotAgeMs: Math.max(1e3, num("OLIVE_REALTIME_MAX_SPOT_AGE_MS", 1e4)),
    ivSpreadThresholdVols: num("IV_SPREAD_THRESHOLD_VOLS", 3),
    minBookSize: num("MIN_BOOK_SIZE", 0.1),
    maxRelBookWidth: num("MAX_REL_BOOK_WIDTH", 0.2),
    nearExpiryDays: num("NEAR_EXPIRY_DAYS", 2),
    solanaFeeUsdc: num("SOLANA_FEE_USDC", 0.05),
    callputExecutionFeeEth: num("CALLPUT_EXECUTION_FEE_ETH", CALLPUT_EXECUTION_FEE_ETH),
    // 5 bp on every non-capped fill since 2026-10-21 11:21 UTC (2.5 bp before) — DATA_SOURCES row 77.
    oliveFeeNotionalBps: num("OLIVE_FEE_NOTIONAL_BPS", 5),
    // Quadratic above the kink since 2026-11-17 10:59 UTC (docs + every state-history bucket) — row 79.
    oliveRateCurveShape: str("OLIVE_RATE_CURVE_SHAPE", "quadratic") === "linear" ? "linear" : "quadratic",
    oliveFeePremiumPct: num("OLIVE_FEE_PREMIUM_PCT", 10),
    capitalBorrowRateApr: num("CAPITAL_BORROW_RATE_APR", 0.08),
    capitalFreeDays: num("CAPITAL_FREE_DAYS", 14),
    capitalBasis: str("CAPITAL_BASIS", "margin") === "collateral" ? "collateral" : "margin",
    // Waived: the order ticket reads "Fees 0%" (2026-12-13). Set 6.5 (5 taker + 1.5 settlement) when Hypercall starts charging.
    hypercallFeeBps: num("HYPERCALL_FEE_BPS", 0),
    dataDir: str("DATA_DIR", "./data"),
    historyRetentionDays: Math.max(1, num("HISTORY_RETENTION_DAYS", 7)),
    alertsEnabled: bool("ALERTS_ENABLED", false),
    alertWebhookUrl: str("ALERT_WEBHOOK_URL", ""),
    alertCooldownMs: num("ALERT_COOLDOWN_MS", 3e5),
    alertsExecutableOnly: bool("ALERTS_EXECUTABLE_ONLY", true),
    telegramBotToken: str("TELEGRAM_BOT_TOKEN", ""),
    telegramChatId: str("TELEGRAM_CHAT_ID", ""),
    discordWebhookUrl: str("DISCORD_WEBHOOK_URL", ""),
    alertMinTotalUsdc: num("ALERT_MIN_TOTAL_USDC", 0),
    makerAlertsEnabled: bool("MAKER_ALERTS", true),
    makerAlertMinNetUsdc: num("MAKER_ALERT_MIN_NET_USDC", 5),
    makerAlertMinNetPct: num("MAKER_ALERT_MIN_NET_PCT", 10) / 100,
    makerAlertMinTotalUsdc: num("MAKER_ALERT_MIN_TOTAL_USDC", 10),
    makerAlertMinTheoMultiple: num("MAKER_ALERT_MIN_THEO_MULTIPLE", 0),
    makerAlertMinCleanMultiple: num("MAKER_ALERT_MIN_CLEAN_MULTIPLE", 2),
    makerAlertCooldownMs: num("MAKER_ALERT_COOLDOWN_MS", 6e5),
    priceAlerts: parsePriceAlerts(process.env.PRICE_ALERTS),
    priceAlertRearmPct: num("PRICE_ALERT_REARM_PCT", 1) / 100,
    lastingAlertsEnabled: bool("LASTING_ALERTS", true),
    lastingAlertMinMs: num("LASTING_ALERT_MIN_MINUTES", 5) * 6e4,
    lastingAlertMinUsdc: num("LASTING_ALERT_MIN_USDC", 25),
    lastingRealertMs: num("LASTING_REALERT_MINUTES", 60) * 6e4,
    lastingMakerMinMs: num("LASTING_MAKER_ALERT_MIN_MINUTES", 2) * 6e4,
    lastingInstantUsdc: num("LASTING_ALERT_INSTANT_USDC", 250),
    lastingMinPer1000Usdc: num("LASTING_ALERT_MIN_PER_1000", 2.5),
    lastingMinNowUsdc: num("LASTING_ALERT_MIN_NOW_USDC", 10),
    lastingStateFile: join(str("DATA_DIR", "./data"), "lasting.json")
  };
}

// ../shared/src/types.ts
var MS_PER_YEAR = 365 * 24 * 60 * 60 * 1e3;

// ../shared/src/venueSpecs.ts
var always = () => true;
var usdtFor = (is) => (underlying) => is(underlying) ? "USDT" : "USD";
var btcOrEth = (u) => u === "BTC" || u === "ETH";
var DERIVE_FUTURE_SETTLED = /* @__PURE__ */ new Set(["US500", "US100", "WTI"]);
var DERIVE_CLOSE_SETTLED = /* @__PURE__ */ new Set([
  "NVDA",
  "ANT",
  "TSLA",
  "GOOGL",
  "SNDK",
  "AAPL",
  "AMZN",
  "META",
  "MSTR",
  "AMD",
  "SPCX",
  "SKHY"
]);
var VENUE_SPECS = {
  // Docs settlement.md (row 95): crypto 30-min TWAP of spot to 08:00 UTC; stocks a 2-min
  // spot TWAP (row 130) and WTI a 2-min futures VWAP; US500/US100 a 30-s VWAP of the assigned future.
  derive: {
    label: "Derive",
    quoteKind: "book",
    canSell: always,
    tradingCutoffMs: 0,
    settlementAsset: () => "USDC",
    settlementWindowHours: (u) => u === "US500" || u === "US100" ? 30 / 3600 : DERIVE_CLOSE_SETTLED.has(u) || u === "WTI" ? 2 / 60 : 0.5,
    settlesOnFuture: (u) => DERIVE_FUTURE_SETTLED.has(u),
    // Docs say RWA markets run 23/5; the public trade history shows NVDA options filling every day and hour (row 107).
    stockHours: "always"
  },
  // An Olive option can be opened only while its expiry is more than one day away (docs
  // open-option "must exceed one day"; DATA_SOURCES rows 6, 81). The app's Olive leg is always a buy.
  olive: { label: "Olive", quoteKind: "amm_synthetic", canSell: () => false, tradingCutoffMs: 24 * 36e5, settlementAsset: () => "USDC", settlementWindowHours: 0 },
  // Delivery prices ran a median 11.5 bps over Deribit's on 60 expiries (row 129); its stock/ETF indices are in USD.
  coincall: {
    label: "Coincall",
    quoteKind: "book",
    canSell: always,
    tradingCutoffMs: 15 * 6e4,
    settlementAsset: () => "USDT",
    settlementWindowHours: 0.5,
    settlementQuote: usdtFor((u) => u !== "SPY" && u !== "QQQ")
  },
  // The owner's ANT legs filled on a Saturday (row 107).
  // Crypto settles on Hyperliquid's oracle, which follows the USDT price (row 129).
  hypercall: {
    label: "Hypercall",
    quoteKind: "rfq",
    canSell: always,
    tradingCutoffMs: 0,
    settlementAsset: () => "USDC",
    settlementWindowHours: 0.5,
    settlementQuote: usdtFor(btcOrEth),
    stockHours: "always"
  },
  callput: {
    label: "Callput",
    quoteKind: "indicative",
    canSell: always,
    tradingCutoffMs: 30 * 6e4,
    settlementAsset: (kind) => kind === "call" ? "underlying" : "USDC",
    settlementWindowHours: 0.5,
    settlementQuote: usdtFor(btcOrEth),
    // The OLP vault fills whatever the keeper accepts; no size is published (rows 40, 86).
    sizeUnpublished: true
  },
  // Tradeable since 2026-11-05 (row 48); REFERENCE_VENUES can make it reference-only.
  // BTC/ETH read from the inverse book (coin-settled); SOL from the USDC-linear book.
  deribit: {
    label: "Deribit",
    quoteKind: "book",
    canSell: always,
    tradingCutoffMs: 0,
    settlementAsset: (_kind, underlying) => underlying === "BTC" || underlying === "ETH" ? "underlying" : "USDC",
    settlementWindowHours: 0.5
  },
  // Coin-margined BTC/ETH (settleCcy BTC/ETH); SOL, HYPE and gold (XAU) from the
  // USD-margined _UM families (settleCcy USD — treated as USDT, row 92). Settlement
  // averaging and any pre-expiry halt are not documented in what we could read:
  // 0.5 h is an assumption (row 56). Cutoff: a fill 20.5 min before the 2026-12-13 08:00 expiry and
  // none after (BTC/ETH dailies, row 108) — 20 min, the most the evidence allows.
  okx: {
    label: "OKX",
    quoteKind: "book",
    canSell: always,
    tradingCutoffMs: 20 * 6e4,
    settlementAsset: (_kind, underlying) => underlying === "BTC" || underlying === "ETH" ? "underlying" : "USDT",
    settlementWindowHours: 0.5
  },
  // Cash-settled in USDC at 08:00 UTC on Aevo's spot index (docs, row 91). The
  // settlement averaging window and any pre-expiry halt are not documented: a
  // single print (largest basis estimate) and a 30 min cutoff are assumptions.
  aevo: { label: "Aevo", quoteKind: "book", canSell: always, tradingCutoffMs: 30 * 6e4, settlementAsset: () => "USDC", settlementWindowHours: 0 },
  // USDT-margined (one {U}_USDT family per underlying). Settlement averaging 0.5 h is an assumption
  // (row 60); no cutoff — ETH dailies filled at 07:59:59 before the 2026-12-13 08:00 expiry (row 108).
  // Settle prices ran 8 bps over Deribit's (row 129); the CL oil index (WTI) is in USD.
  gate: {
    label: "Gate",
    quoteKind: "book",
    canSell: always,
    tradingCutoffMs: 0,
    settlementAsset: () => "USDT",
    settlementWindowHours: 0.5,
    settlementQuote: usdtFor((u) => u !== "WTI")
  },
  // Dated options, cash-settled in USDC on a 30-min TWAP of Paradex's spot
  // oracle (docs). No pre-expiry halt is documented: 30 min is a
  // conservative assumption (DATA_SOURCES row 67). Stock options fill outside the NYSE session
  // (NVDA: Sat 2026-12-12, Sun 2026-12-13 — row 108).
  paradex: { label: "Paradex", quoteKind: "book", canSell: always, tradingCutoffMs: 30 * 6e4, settlementAsset: () => "USDC", settlementWindowHours: 0.5, stockHours: "always" },
  bybit: { label: "Bybit", quoteKind: "book", canSell: always, tradingCutoffMs: 0, settlementAsset: () => "USDT", settlementWindowHours: 0.5 },
  binance: {
    label: "Binance",
    quoteKind: "book",
    canSell: (u) => u === "BTC" || u === "ETH",
    tradingCutoffMs: 0,
    settlementAsset: () => "USDT",
    settlementWindowHours: 0.5
  }
};
var RFQ_SPECS = {
  // docs RFQ v2 (2026-12-25): legs 1-10, no size floor stated; option taker fee 0% (venue-rules/fees).
  hypercall: { minContracts: () => null, takerFee: "zero", access: "RFQ v2: listed accounts during the rollout" },
  // docs rfq-create: quantity ≥ the largest leg's minimum block size (BTC 0.001, ETH 0.1, HYPE 1); fees page: RFQ takers 0%.
  paradex: {
    minContracts: (u) => ({ BTC: 1e-3, ETH: 0.1, HYPE: 1 })[u] ?? null,
    takerFee: "zero",
    access: "enable RFQ on the account first"
  },
  // docs trading/rfq state no RFQ minimum: "100 × minimum_amount" is the block-trade rule. Public single-leg RFQ fills go
  // down to 0.01 BTC, 0.1 ETH, 2 NVDA (2026-12-26, row 124).
  // RFQ fills pay the taker notional rate plus a $0.5 base per trade: the book model (+$0.5 per order) stands in.
  derive: {
    minContracts: () => null,
    takerFee: "book",
    access: "session key with trade:rfq for the asset"
  },
  // help "Building RFQs": absolute notional ≥ US$1,000 (one regional page says US$10,000); ≤ 15 legs.
  okx: { minContracts: () => null, minNotionalUsd: 1e3, takerFee: "book", access: "block trading on the account" },
  // Block RFQ: options blocks ≥ 25 BTC / 250 ETH (help-centre figures via search; the page refuses automated reads).
  deribit: {
    minContracts: (u) => u === "BTC" ? 25 : u === "ETH" ? 250 : null,
    takerFee: "book",
    access: "API key with block_rfq scope"
  },
  // API docs list block-trade request endpoints; no minimum stated.
  coincall: { minContracts: () => null, takerFee: "book", access: "block-trade access on the account" }
};
function settlementWindowHours(venue, underlying) {
  const w = VENUE_SPECS[venue].settlementWindowHours;
  return typeof w === "function" ? w(underlying) : w;
}
function settlesApart(a, b2, underlying) {
  return settlementWindowHours(a, underlying) !== settlementWindowHours(b2, underlying) || (VENUE_SPECS[a].settlesOnFuture?.(underlying) ?? false) !== (VENUE_SPECS[b2].settlesOnFuture?.(underlying) ?? false);
}
function settlementQuote(venue, underlying) {
  return VENUE_SPECS[venue].settlementQuote?.(underlying) ?? "USD";
}
var VENUE_ORDER = ["derive", "olive", "coincall", "hypercall", "callput", "deribit", "okx", "gate", "paradex", "aevo", "bybit", "binance"];

// ../shared/src/signal.ts
var NON_EXECUTABLE_FLAGS = /* @__PURE__ */ new Set([
  // one_sided / thin_book are judged on the side each leg trades; wide_book is informational (row 108).
  "no_book",
  "one_sided",
  "thin_book",
  "stale",
  "mismatched_legs",
  "trading_cutoff",
  // The venue trades this leg only inside a spread (Callput, DATA_SOURCES row 87): a single-option quote is not a fill.
  "spread_only"
]);
var HEADLINE_BLOCKING_FLAGS = /* @__PURE__ */ new Set([
  // index_drift (a leg's venue index >0.5% off the other venues', row 110) is informational: the quotes fill,
  // the gap closes when the index catches up — the lasting-gap lane labels it.
  // price_distortion (a book far off its own mark) is informational since 2026-12-13: that book is the
  // mispricing — the owner sold 500 ANT 110-P into a Derive bid far over its mark (row 108).
  ...NON_EXECUTABLE_FLAGS,
  "fill_model_skipped",
  // Unproven fillability: lifted per venue only with live-fill evidence. single_maker was lifted on
  // 2026-12-13: the owner fills one maker's RFQ quotes at size (row 108).
  "indicative_quote",
  // A venue the user cannot trade (REFERENCE_VENUES): shown for reference, never headline.
  "reference_venue",
  // A venue that publishes no quote size (Callput): tradable, but the clip is unknown.
  "size_unknown",
  // Stock underlyings outside the NYSE session; an Olive wrapper (xStock, PAXG)
  // hedged with a different instrument (the stock, XAUT) — unverified basis.
  "market_closed",
  "wrapper_basis",
  // Olive's demand surface (row 99) could not be read: its markup and push are unknown, so the Olive price is a floor.
  "demand_surface_unknown"
]);
function honestTotalNetUsdc(s) {
  if (s.bestClipExpectedTotalUsdc != null && s.bestClipSize != null && s.expectedTotalNetUsdc != null) {
    return Math.min(s.totalNetUsdc ?? s.bestClipExpectedTotalUsdc, Math.max(s.expectedTotalNetUsdc, s.bestClipExpectedTotalUsdc));
  }
  if (s.expectedTotalNetUsdc != null) return Math.min(s.totalNetUsdc ?? s.expectedTotalNetUsdc, s.expectedTotalNetUsdc);
  return s.totalNetUsdc;
}
function honestClipSize(s) {
  if (s.bestClipExpectedTotalUsdc != null && s.bestClipSize != null && s.expectedTotalNetUsdc != null && s.bestClipExpectedTotalUsdc > s.expectedTotalNetUsdc) {
    return s.bestClipSize;
  }
  return s.maxExecutableSize ?? null;
}
function orderFeesUsdc(s) {
  if (s.netAfterCapitalUsdc == null || s.maxExecutableSize == null || s.totalNetUsdc == null) return 0;
  return Math.max(0, s.netAfterCapitalUsdc * s.maxExecutableSize - s.totalNetUsdc);
}
function fitToCash(clip, cash) {
  const { size, totalUsdc, capitalPerContractUsdc: per } = clip;
  if (size == null || !(size > 0) || totalUsdc == null || per == null || !(per > 0) || !(cash > 0)) return null;
  const whole = per * size <= cash;
  const contracts = whole ? size : Math.floor(cash / per * 100 + 1e-9) / 100;
  if (!(contracts > 0)) return { contracts: 0, totalUsdc: 0, cashUsedUsdc: 0 };
  const fees = clip.orderFeesUsdc ?? 0;
  return { contracts, totalUsdc: whole ? totalUsdc : (totalUsdc + fees) * contracts / size - fees, cashUsedUsdc: per * contracts };
}
function payPerThousand(clip) {
  return fitToCash(clip, 1e3)?.totalUsdc ?? null;
}
function signalCashFit(s, cash) {
  return fitToCash({ size: honestClipSize(s), totalUsdc: honestTotalNetUsdc(s), capitalPerContractUsdc: s.capitalUsdc, orderFeesUsdc: orderFeesUsdc(s) }, cash);
}
function closingRiskUsdc(p, underlying) {
  if (p.settlementBasisUsdc == null || p.buyVenue == null || p.sellVenue == null) return null;
  return settlesApart(p.buyVenue, p.sellVenue, underlying) ? p.settlementBasisUsdc : null;
}
function isTwoLegExecutable(s) {
  return s.buyVenue != null && s.sellVenue != null && !s.flags.includes("direction_limited");
}
function isHeadlineProfitable(s) {
  const total = honestTotalNetUsdc(s);
  return s.isProfitable && s.netAfterCapitalUsdc != null && total != null && total > 0 && !s.flags.some((f) => HEADLINE_BLOCKING_FLAGS.has(f));
}

// ../shared/src/math/bs.ts
function normPdf(x) {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}
function normCdf(x) {
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.2316419 * ax);
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const cdf = 1 - normPdf(ax) * poly;
  return x >= 0 ? cdf : 1 - cdf;
}
function bsPrice({ forward: F, strike: K, tauYears: T, vol: s, discountFactor: df, kind }) {
  if (T <= 0 || s <= 0 || F <= 0 || K <= 0) {
    const intrinsic = kind === "call" ? Math.max(F - K, 0) : Math.max(K - F, 0);
    return df * intrinsic;
  }
  const sq = s * Math.sqrt(T);
  const d1 = (Math.log(F / K) + 0.5 * s * s * T) / sq;
  const d2 = d1 - sq;
  return kind === "call" ? df * (F * normCdf(d1) - K * normCdf(d2)) : df * (K * normCdf(-d2) - F * normCdf(-d1));
}
function bsGreeks(inputs) {
  const { forward: F, strike: K, tauYears: T, vol: s, discountFactor: df, kind } = inputs;
  if (T <= 0 || s <= 0 || F <= 0 || K <= 0) {
    return { delta: NaN, gamma: NaN, vega: NaN, thetaPerYear: NaN };
  }
  const sq = s * Math.sqrt(T);
  const d1 = (Math.log(F / K) + 0.5 * s * s * T) / sq;
  const d2 = d1 - sq;
  const nd1 = normPdf(d1);
  const sign = kind === "call" ? 1 : -1;
  const delta = df * (sign * normCdf(sign * d1));
  const gamma = df * nd1 / (F * sq);
  const vega = df * F * nd1 * Math.sqrt(T);
  const thetaPerYear = df * (-(F * nd1 * s) / (2 * Math.sqrt(T)) + sign * 0) + (kind === "call" ? 0 : 0);
  return { delta, gamma, vega, thetaPerYear };
}
function impliedVol(price, inputs, opts = {}) {
  const { lo = 1e-4, hi = 5, iterations = 200 } = opts;
  if (!(price >= 0) || !Number.isFinite(price)) return null;
  const intrinsic = bsPrice({ ...inputs, vol: 0 });
  const upperBound = inputs.kind === "call" ? inputs.discountFactor * inputs.forward : inputs.discountFactor * inputs.strike;
  const eps = Math.max(1e-12, upperBound * 1e-9);
  if (price < intrinsic - eps || price > upperBound + eps) return null;
  let a = lo;
  let b2 = hi;
  let fa = bsPrice({ ...inputs, vol: a }) - price;
  const fb = bsPrice({ ...inputs, vol: b2 }) - price;
  if (fa === 0) return a;
  if (fb === 0) return b2;
  if (fa > 0 || fb < 0) return null;
  let mid = a;
  for (let i = 0; i < iterations; i++) {
    mid = a + (b2 - a) / 2;
    const fm = bsPrice({ ...inputs, vol: mid }) - price;
    if (fm === 0 || b2 - a < 1e-10) break;
    if (fa * fm < 0) {
      b2 = mid;
    } else {
      a = mid;
      fa = fm;
    }
  }
  let sigma = mid;
  for (let i = 0; i < 5; i++) {
    const p = bsPrice({ ...inputs, vol: sigma });
    const v = bsGreeks({ ...inputs, vol: sigma }).vega;
    if (!Number.isFinite(v) || v < 1e-12) break;
    const step = (p - price) / v;
    if (!Number.isFinite(step)) break;
    sigma -= step;
    if (sigma <= 0 || sigma > 10) {
      sigma = mid;
      break;
    }
  }
  return sigma;
}
function yearsBetween(fromMs, toMs2) {
  return Math.max(0, (toMs2 - fromMs) / (365 * 24 * 60 * 60 * 1e3));
}

// ../shared/src/math/svi.ts
function sviTotalVariance(k, p) {
  const km = k - p.m;
  return p.a + p.b * (p.rho * km + Math.sqrt(km * km + p.sigma * p.sigma));
}
function sviImpliedVol(slice, strike, tauYears) {
  const tau = tauYears ?? slice.refTau;
  if (!(tau > 0) || !(strike > 0) || !(slice.forward > 0)) return null;
  const k = Math.log(strike / slice.forward);
  const w = sviTotalVariance(k, slice);
  if (!Number.isFinite(w) || w <= 0) return null;
  const iv = Math.sqrt(w / tau);
  return Number.isFinite(iv) && iv > 0 && iv < 10 ? iv : null;
}
function sampleSviSlice(slice, range = 0.35, points = 41) {
  const out = [];
  for (let i = 0; i < points; i++) {
    const m = -range + 2 * range * i / (points - 1);
    const strike = slice.forward * Math.exp(m);
    const iv = sviImpliedVol(slice, strike);
    if (iv != null) out.push({ strike, iv });
  }
  return out;
}

// ../shared/src/math/oliveSurface.ts
var TENOR_DAYS = [1, 7, 30, 90, 180, 365];
var COLS = 13;
var NODES = 78;
var SLOTS = 367;
var YEAR_SECONDS = 31536e3;
var DEPTH_TENOR_YEARS = 30 / 365;
var kGridAt = (a, b2) => {
  const dr = Math.abs(Math.floor(a / COLS) - Math.floor(b2 / COLS));
  const dc = Math.abs(a % COLS - b2 % COLS);
  return Math.round(1e9 * Math.exp(-((1.5 * dr) ** 2 + dc * dc) / 2)) / 1e9;
};
var kDate = (n1, n2) => Math.max(0, 1e9 - Math.abs(Math.round(1e9 * Math.log(n1)) - Math.round(1e9 * Math.log(n2)))) / 1e9;
var slotOf = (day) => (day % SLOTS + SLOTS) % SLOTS;
var floor6 = (x) => Math.floor(x * 1e6) / 1e6;
var oliveWheelDay = (tSec) => Math.floor((tSec - 28800) / 86400);
function advanceDemandSide(e, nowSec) {
  const day = Math.max(0, oliveWheelDay(nowSec));
  let { dateLevels, dateToday } = e;
  if (e.dateToday === 0) dateToday = day;
  else if (day > e.dateToday) {
    dateLevels = [...e.dateLevels];
    for (let i = 0; i < Math.min(day - e.dateToday, SLOTS); i++) dateLevels[(e.dateToday + i) % SLOTS] = 0;
    dateToday = day;
  }
  const dt = nowSec - e.lastFadeAt;
  if (!(dt > 0) || !(e.halfLifeSeconds > 0)) return { ...e, dateLevels, dateToday };
  const h = dt / e.halfLifeSeconds;
  const f = 2 ** -h;
  return { ...e, dateLevels, dateToday, fadeIndex: e.fadeIndex + h, lastFadeAt: nowSec, pushes: e.pushes.map((p) => p * f) };
}
function oliveSurfaceDepthUsd(heldUsd, vol) {
  if (!(heldUsd > 0) || !(vol > 0)) return 0;
  const frac = bsPrice({ forward: 1, strike: 1, tauYears: DEPTH_TENOR_YEARS, vol, discountFactor: 1, kind: "call" });
  return frac > 0 ? Math.floor(1e6 * heldUsd * frac) / 1e6 : 0;
}
function placementOf(strike, spot, vol, tauSec) {
  if (![strike, spot, vol, tauSec].every((x) => Number.isFinite(x) && x > 0)) return null;
  const c = Math.min(COLS - 1, Math.max(0, (Math.log(strike / spot) / (vol * Math.sqrt(tauSec / YEAR_SECONDS)) + 3) / 0.5));
  const col = Math.min(COLS - 2, Math.floor(c));
  const p = c - col;
  const days = Math.min(365, Math.max(1, tauSec / 86400));
  let row = 0;
  while (row < 4 && TENOR_DAYS[row + 1] < days) row++;
  const lo = Math.log(TENOR_DAYS[row]);
  const g = Math.min(1, Math.max(0, (Math.log(days) - lo) / (Math.log(TENOR_DAYS[row + 1]) - lo)));
  return { row, col, shares: [(1 - g) * (1 - p), (1 - g) * p, g * (1 - p), g * p], scale: Math.sqrt(Math.sqrt(days / 30)) };
}
function dateOf(expiresAtSec) {
  const t = 3600 * Math.floor(expiresAtSec / 3600);
  const day = Math.ceil((t - 28800) / 86400);
  const hours = (t - (28800 + (day - 1) * 86400)) / 3600;
  return { day, shares: [1 - hours / 24, hours / 24] };
}
function prepareSurfacePoint(side, order, nowSec) {
  if (!(side.enabled && (side.gridStrength > 0 || side.dateStrength > 0))) return { kind: "flat" };
  const pl = placementOf(order.strike, order.spot, order.vol, order.expiresAtSec - nowSec);
  if (!pl) return { kind: "flat" };
  const e = advanceDemandSide(side, nowSec);
  const depth = oliveSurfaceDepthUsd(order.heldUsd, order.vol);
  if (!(depth > 0)) return { kind: "refused" };
  const sqrtGrid = Math.sqrt(e.gridStrength / depth);
  const sqrtDate = Math.sqrt(e.dateStrength / depth);
  const base = pl.row * COLS + pl.col;
  const nodes = [base, base + 1, base + COLS, base + COLS + 1];
  const fieldAt = (node) => {
    let s = 0;
    for (let l = 0; l < NODES; l++) if (e.pushes[l]) s += kGridAt(node, l) * e.pushes[l];
    return s;
  };
  const nodeField = nodes.map(fieldAt);
  const nodeKernel = nodes.map((a) => nodes.map((b2) => kGridAt(a, b2)));
  let gridField = 0, gridSelf = 0;
  pl.shares.forEach((w, n) => {
    if (!w) return;
    gridField += w * nodeField[n];
    pl.shares.forEach((w2, t) => {
      gridSelf += w * w2 * nodeKernel[n][t];
    });
  });
  const date = dateOf(order.expiresAtSec);
  const ahead = (day) => {
    const n = day - e.dateToday + 1;
    return n >= 1 && n <= SLOTS ? n : null;
  };
  const idx = [ahead(date.day - 1), ahead(date.day)];
  const dateField = [0, 0];
  for (let t = 1; t <= SLOTS; t++) {
    const lv = e.dateLevels[slotOf(e.dateToday + t - 1)] ?? 0;
    if (lv) idx.forEach((n, i) => {
      if (n !== null) dateField[i] += kDate(n, t) * lv;
    });
  }
  const [u0, u1] = date.shares;
  const dateKernel = idx[0] !== null && idx[1] !== null ? kDate(idx[0], idx[1]) : 0;
  const dateSelf = u0 * u0 + u1 * u1 + 2 * u0 * u1 * dateKernel;
  return {
    kind: "point",
    point: {
      markup: (sqrtGrid * gridField + sqrtDate * (u0 * dateField[0] + u1 * dateField[1])) / pl.scale,
      climbPerDollar: (sqrtGrid * sqrtGrid * gridSelf + sqrtDate * sqrtDate * dateSelf) / pl.scale,
      depthUsd: depth,
      scale: pl.scale,
      sqrtGrid,
      sqrtDate,
      shares: pl.shares,
      dateShares: date.shares,
      nodeField,
      nodeKernel,
      dateField,
      dateValid: [idx[0] !== null, idx[1] !== null],
      dateKernel
    }
  };
}
function surfaceBuyForBudget(pt, flatPrice, priceAt, budget) {
  if (!(budget > 0) || !(flatPrice > 0)) return null;
  const flat = { extraUsd: 0, contracts: budget / flatPrice, markupBefore: pt.markup, markupAfter: pt.markup };
  if (!(pt.climbPerDollar > 0)) return flat;
  const ratioAt = (m) => {
    const mm = Math.max(m, 0.01);
    const slope = (priceAt(mm) - flatPrice) / mm;
    return Number.isFinite(slope) && slope > 0 ? flatPrice / slope : null;
  };
  const climb = (ratio2) => {
    const r = pt.markup + ratio2;
    const v2 = Math.sqrt(r * r + 2 * budget * pt.climbPerDollar / pt.scale) - r;
    return Number.isFinite(v2) && v2 > 0 ? v2 : 0;
  };
  const r0 = ratioAt(pt.markup);
  if (r0 === null) return flat;
  let ratio = r0;
  for (let k = 0; k < 2; k++) {
    const v2 = climb(ratio);
    if (v2 <= 0) break;
    const rm = ratioAt(pt.markup + v2 / 2), re = ratioAt(pt.markup + v2);
    if (rm === null || re === null) break;
    ratio = (r0 + 4 * rm + re) / 6;
  }
  const v = climb(ratio);
  const push = v / pt.climbPerDollar;
  const nodes = pt.shares.map((w) => floor6(pt.sqrtGrid * push * w));
  const date = pt.dateShares.map((w) => floor6(pt.sqrtDate * push * w));
  if (nodes.every((x) => x === 0) && date.every((x) => x === 0)) return flat;
  let gridOverlap = 0, gridSelf = 0;
  nodes.forEach((w, n) => {
    if (!w) return;
    gridOverlap += w * pt.nodeField[n];
    nodes.forEach((w2, t) => {
      gridSelf += w * pt.nodeKernel[n][t] * w2;
    });
  });
  let dateOverlap = 0, dateSelf = 0;
  date.forEach((w, r) => {
    if (!w || !pt.dateValid[r]) return;
    dateOverlap += w * pt.dateField[r];
    date.forEach((w2, r2) => {
      if (w2 && pt.dateValid[r2]) dateSelf += w * (r === r2 ? 1 : pt.dateKernel) * w2;
    });
  });
  const extraUsd = Math.max(0, gridOverlap + gridSelf / 2) + Math.max(0, dateOverlap + dateSelf / 2);
  if (extraUsd >= budget) return null;
  return { extraUsd, contracts: (budget - extraUsd) / flatPrice, markupBefore: pt.markup, markupAfter: pt.markup + v };
}
function oliveSurfaceMarkup(side, order, nowSec) {
  if (!side) return 0;
  const prep = prepareSurfacePoint(side, order, nowSec);
  return prep.kind === "point" ? prep.point.markup : 0;
}

// ../shared/src/math/olive.ts
function oliveStrikeBounds(spot, vol, tauYears, rates, sigmas = 1) {
  const rootT = Math.sqrt(Math.max(tauYears, 0));
  return {
    lower: spot * Math.exp(-rates.usdcApr * tauYears - sigmas * vol * rootT),
    upper: spot * Math.exp(rates.tokenApr * tauYears + sigmas * vol * rootT)
  };
}
function curveRateBpsAt(points, utilizationBps, shape = "linear") {
  if (points.length === 0) return null;
  const u = Math.min(1e4, Math.max(0, utilizationBps));
  if (u <= points[0].utilizationBps) return points[0].rateBps;
  for (let i = 1; i < points.length; i++) {
    const p1 = points[i];
    if (u <= p1.utilizationBps) {
      const p0 = points[i - 1];
      const x = (u - p0.utilizationBps) / (p1.utilizationBps - p0.utilizationBps);
      return p0.rateBps + (p1.rateBps - p0.rateBps) * (shape === "quadratic" && i >= 2 ? x * x : x);
    }
  }
  return points[points.length - 1].rateBps;
}
var PROTOCOL_YEAR_SECONDS = 365 * 86400;
function fixedRatePremiumBps(side, owned, tSeconds, extra = 0) {
  if (!(owned > 0) || !(tSeconds > 0) || !(side.betaBps > 0)) return 0;
  const timeValue = side.timeValue + extra * tSeconds;
  const exposure = side.exposure + extra;
  const u2dBps = Math.floor(timeValue * 1e4 / (owned * PROTOCOL_YEAR_SECONDS));
  if (u2dBps <= 0) return 0;
  const tau = exposure > 0 ? Math.floor(timeValue / exposure) : 0;
  if (tau === 0) return Math.floor(side.betaBps * u2dBps / 1e4 + 0.5);
  return Math.floor(side.betaBps * u2dBps * tSeconds / (1e4 * (tSeconds + tau)) + 0.5);
}
function oliveFixedQuoteBps(curve, fixedRate, owned, locked, tSeconds, extra = 0, shape = "linear") {
  const utilBps = Math.floor((locked + extra) / owned * 1e4 + 1e-9);
  return Math.floor((curveRateBpsAt(curve, utilBps, shape) ?? 0) + 1e-9) + (fixedRate ? fixedRatePremiumBps(fixedRate, owned, tSeconds, extra) : 0);
}
function oliveOrderRateBps(curve, fixedRate, owned, locked, tSeconds, lock, shape = "linear") {
  if (curve.length === 0 || !(owned > 0)) return null;
  const r = (x) => oliveFixedQuoteBps(curve, fixedRate, owned, locked, tSeconds, x, shape);
  const r0 = r(0);
  if (!(lock > 0)) return r0;
  const cuts = [0];
  for (const p of curve.slice(1, -1)) {
    const x = p.utilizationBps / 1e4 * owned - locked;
    if (x > 0 && x < lock && x > cuts[cuts.length - 1]) cuts.push(x);
  }
  cuts.push(lock);
  let weighted = 0;
  for (let i = 1; i < cuts.length; i++) {
    const a = cuts[i - 1], b2 = cuts[i];
    weighted += (b2 - a) * (r(a) + 4 * r((a + b2) / 2) + r(b2)) / 6;
  }
  return Math.max(r0, Math.floor(weighted / lock + 0.5));
}
function expectedFillVwap(input) {
  const { kind, strike, spot, vol, tauYears, size, curve, free, owned, perUnitLocked } = input;
  if (!(size > 0) || !(owned > 0) || free < 0 || curve.length === 0 || !(strike > 0) || !(spot > 0) || !(vol > 0) || !(tauYears > 0) || !(perUnitLocked > 0)) {
    return null;
  }
  const locked0 = Math.max(0, owned - free);
  const premiumAtRate = (r) => kind === "call" ? bsPrice({ forward: spot * Math.exp(r * tauYears), strike, tauYears, vol, discountFactor: Math.exp(-r * tauYears), kind: "call" }) : bsPrice({ forward: spot * Math.exp(-r * tauYears), strike, tauYears, vol, discountFactor: Math.exp(r * tauYears), kind: "put" });
  const premiumAtUtil = (utilFraction) => {
    const rateBps = curveRateBpsAt(curve, utilFraction * 1e4, input.curveShape);
    return premiumAtRate(rateBps != null ? rateBps / 1e4 : 0);
  };
  const u0 = locked0 / owned;
  const endUtil = Math.min(1, (locked0 + size * perUnitLocked) / owned);
  if (input.fixedRate) {
    const tSeconds = tauYears * PROTOCOL_YEAR_SECONDS;
    const rate = (lock) => (oliveOrderRateBps(curve, input.fixedRate, owned, locked0, tSeconds, lock, input.curveShape) ?? 0) / 1e4;
    const p0 = premiumAtRate(rate(0));
    if (!(p0 > 0)) return null;
    if (input.surface) {
      return surfaceFill(input, p0, rate, tSeconds, locked0, endUtil);
    }
    let p1 = p0;
    for (let i = 0; i < 12; i++) {
      const next = premiumAtRate(rate(size * p1 * perUnitLocked / p0));
      if (Math.abs(next - p1) <= 1e-12 * p1) {
        p1 = next;
        break;
      }
      p1 = next;
    }
    const endRate = oliveFixedQuoteBps(curve, input.fixedRate, owned, locked0, tSeconds, size * perUnitLocked, input.curveShape) / 1e4;
    return { quoteEntry: p0, vwapEntry: p1, endEntry: premiumAtRate(endRate), endUtilization: endUtil };
  }
  const TRANCHE_COUNT = 32;
  const step = size / TRANCHE_COUNT;
  let sum = 0;
  for (let i = 0; i < TRANCHE_COUNT; i++) {
    const xMid = (i + 0.5) * step;
    sum += premiumAtUtil((locked0 + xMid * perUnitLocked) / owned);
  }
  return {
    quoteEntry: premiumAtUtil(u0),
    vwapEntry: sum / TRANCHE_COUNT,
    endEntry: premiumAtUtil(endUtil),
    endUtilization: endUtil
  };
}
function surfaceFill(input, p0, rate, tSeconds, locked0, endUtil) {
  const { kind, strike, spot, vol, tauYears, size, perUnitLocked } = input;
  const s = input.surface;
  const prep = prepareSurfacePoint(s.side, { isCall: kind === "call", strike, spot, vol, expiresAtSec: s.expiresAtSec, heldUsd: s.heldUsd }, s.nowSec);
  if (prep.kind === "refused") return null;
  const premium = (r, m) => {
    const v = vol * (1 + m);
    return kind === "call" ? bsPrice({ forward: spot * Math.exp(r * tauYears), strike, tauYears, vol: v, discountFactor: Math.exp(-r * tauYears), kind: "call" }) : bsPrice({ forward: spot * Math.exp(-r * tauYears), strike, tauYears, vol: v, discountFactor: Math.exp(r * tauYears), kind: "put" });
  };
  const r0 = rate(0);
  const m0 = prep.kind === "point" ? prep.point.markup : 0;
  const buyAt = (budget2) => {
    const r = rate(budget2 / p0 * perUnitLocked);
    const flat = premium(r, 0);
    if (!(flat > 0)) return null;
    if (prep.kind !== "point") return { contracts: budget2 / flat, markupAfter: 0, r };
    const buy = surfaceBuyForBudget(prep.point, flat, (m) => premium(r, m), budget2);
    return buy ? { contracts: buy.contracts, markupAfter: buy.markupAfter, r } : null;
  };
  let lo = size * p0;
  let fLo = (buyAt(lo)?.contracts ?? 0) - size;
  let hi = lo * 2;
  let fHi = (buyAt(hi)?.contracts ?? 0) - size;
  for (let i = 0; i < 60 && fHi < 0; i++) {
    lo = hi;
    fLo = fHi;
    hi *= 2;
    fHi = (buyAt(hi)?.contracts ?? 0) - size;
  }
  if (fHi < 0) return null;
  let side = 0;
  let budget = hi;
  for (let i = 0; i < 80; i++) {
    budget = fLo === fHi ? (lo + hi) / 2 : (lo * fHi - hi * fLo) / (fHi - fLo);
    const f = (buyAt(budget)?.contracts ?? 0) - size;
    if (Math.abs(f) <= 1e-10 * size || hi - lo <= 1e-12 * hi) break;
    if (f < 0) {
      lo = budget;
      fLo = f;
      if (side === -1) fHi /= 2;
      side = -1;
    } else {
      hi = budget;
      fHi = f;
      if (side === 1) fLo /= 2;
      side = 1;
    }
  }
  const fill = buyAt(budget);
  if (!fill) return null;
  const endRate = oliveFixedQuoteBps(input.curve, input.fixedRate, input.owned, locked0, tSeconds, size * perUnitLocked, input.curveShape) / 1e4;
  return {
    quoteEntry: premium(r0, m0),
    vwapEntry: budget / size,
    endEntry: premium(endRate, fill.markupAfter),
    endUtilization: endUtil
  };
}

// ../shared/src/math/margin.ts
var SCENARIOS = [
  [0.12, 0.35, 1],
  [0.08, 0, 1],
  [0.04, -0.15, 1],
  [0, 0.35, 1],
  [0, 0, 1],
  [0, -0.15, 1],
  [-0.04, -0.15, 1],
  [-0.08, 0, 1],
  [-0.12, 0.45, 1],
  [0.12, 0, 1],
  [-0.12, 0, 1],
  [0.08, 0.25, 1],
  [-0.08, 0.35, 1],
  [-0.25, 0.7, 0.6],
  [0.25, 0.55, 0.6],
  [-0.4, 0.9, 0.35],
  [0.4, 0.7, 0.35]
];
var RATE = 0.05;
var STRIKE_FLOOR = 0.015;
var GAMMA_OVERLAY_SPOT = 0.01;
var GAMMA_OVERLAY_HOURS = 48;
var MM_FRACTION = 0.85;
function markValue(kind, spot, strike, tauYears, vol) {
  const t = Math.max(tauYears, 0);
  return bsPrice({ forward: spot * Math.exp(RATE * t), strike, tauYears: t, vol, discountFactor: Math.exp(-RATE * t), kind });
}
function hypercallShortMargin({ spot, strike, kind, tauYears, vol }) {
  const m = hypercallPortfolioMargin([{ kind, strike, tauYears, vol, amount: -1 }], spot);
  return { imUsd: m.im, mmUsd: m.mm, scanningUsd: m.scanning };
}
function hypercallPortfolioMargin(options, spot, volShift = 0) {
  const book = (s, volMove) => options.reduce((a, o) => a + o.amount * markValue(o.kind, s, o.strike, o.tauYears, (o.vol + volShift) * (1 + volMove)), 0);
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
var GROUPS = [
  [["BTC", "ETH", "XAUT"], { maxSpot: 0.15, floor: 0.13, mm: 0.09 }],
  [["SOL"], { maxSpot: 0.24, floor: 0.18, mm: 0.14 }],
  [["HYPE", "XRP"], { maxSpot: 0.3, floor: 0.25, mm: 0.18 }],
  [["ZEC", "ADA", "CC", "LIT", "PUMP", "VVV"], { maxSpot: 0.35, floor: 0.3, mm: 0.2 }],
  [["NVDA"], { maxSpot: 0.325, floor: 0.275, mm: 0.2 }],
  [["US500", "US100"], { maxSpot: 0.2, floor: 0.15, mm: 0.12 }],
  [["WTI"], { maxSpot: 0.375, floor: 0.325, mm: 0.25 }]
];
var STRICTEST = { maxSpot: 0.375, floor: 0.325, mm: 0.25 };
function deriveStandardReq(underlying) {
  return GROUPS.find(([assets]) => assets.includes(underlying))?.[1] ?? STRICTEST;
}
function standardShortInitialMargin(underlying, kind, spot, strike, mark) {
  const { maxSpot, floor } = deriveStandardReq(underlying);
  if (kind === "call") {
    const otm2 = Math.max(0, strike - spot);
    return Math.max(maxSpot - otm2 / spot, floor) * spot + mark;
  }
  const otm = Math.max(0, spot - strike);
  return Math.max((maxSpot - otm / spot) * spot, floor * strike) + mark;
}
function shortLegInitialMargin(venue, p) {
  if (venue === "olive") return null;
  if (venue === "hypercall" && p.vol != null && p.vol > 0) {
    return hypercallShortMargin({ spot: p.spot, strike: p.strike, kind: p.kind, tauYears: p.tauYears, vol: p.vol }).imUsd;
  }
  return standardShortInitialMargin(p.underlying, p.kind, p.spot, p.strike, p.mark);
}
function pairCapitalUsd(sellVenue, entryPrice, collateral, short) {
  const im = short ? shortLegInitialMargin(sellVenue, short) : null;
  if (im == null || !Number.isFinite(im)) return collateral;
  return Math.max(0, entryPrice ?? 0) + Math.min(im, collateral);
}
function capitalDragUsd(capitalUsd, apr, tauYears, freeDays = 0) {
  return freeDays > 0 && tauYears * 365 <= freeDays ? 0 : capitalUsd * apr * tauYears;
}

// ../shared/src/math/settlementLevel.ts
function levelGapUsdc(p) {
  const at = (forward) => bsPrice({ forward, strike: p.strike, tauYears: p.tauYears, vol: p.vol, discountFactor: 1, kind: p.kind });
  return Math.max(0, at(p.sellLevel) - at(p.buyLevel));
}
function usdtLevelRatio(buy, sell, underlying, usdtUsd) {
  if (usdtUsd == null || !(usdtUsd > 0)) return null;
  const b2 = settlementQuote(buy, underlying);
  const s = settlementQuote(sell, underlying);
  if (b2 === s) return null;
  return s === "USDT" ? usdtUsd : 1 / usdtUsd;
}

// ../shared/src/marketHours.ts
var HOLIDAYS = /* @__PURE__ */ new Set([
  "2026-01-01",
  "2026-01-19",
  "2026-02-16",
  "2026-04-03",
  "2026-05-25",
  "2026-06-19",
  "2026-07-03",
  "2026-09-07",
  "2026-11-26",
  "2026-12-25",
  "2027-01-01",
  "2027-01-18",
  "2027-02-15",
  "2027-03-26",
  "2027-05-31",
  "2027-06-18",
  "2027-07-05",
  "2027-09-06",
  "2027-11-25",
  "2027-12-24"
]);
var EARLY_CLOSE = /* @__PURE__ */ new Set(["2026-11-27", "2026-12-24", "2027-11-26"]);
var COVERED_THROUGH = "2027-12-31";
var NY = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  weekday: "short",
  hour12: false
});
function isUsEquitySessionOpen(ts) {
  const parts = Object.fromEntries(NY.formatToParts(new Date(ts)).map((p) => [p.type, p.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  if (date > COVERED_THROUGH || HOLIDAYS.has(date) || parts.weekday === "Sat" || parts.weekday === "Sun") return false;
  const minutes2 = Number(parts.hour) % 24 * 60 + Number(parts.minute);
  const close = EARLY_CLOSE.has(date) ? 13 * 60 : 16 * 60;
  return minutes2 >= 9 * 60 + 30 && minutes2 < close;
}

// src/util.ts
function sleep(ms) {
  return new Promise((resolve2) => setTimeout(resolve2, ms));
}
var yieldToEventLoop = () => new Promise((resolve2) => setImmediate(resolve2));
var RateLimiter = class {
  constructor(minIntervalMs, windowMs, maxPerWindow) {
    this.minIntervalMs = minIntervalMs;
    this.windowMs = windowMs;
    this.maxPerWindow = maxPerWindow;
  }
  minIntervalMs;
  windowMs;
  maxPerWindow;
  timestamps = [];
  configure(minIntervalMs, windowMs, maxPerWindow) {
    this.minIntervalMs = minIntervalMs;
    this.windowMs = windowMs;
    this.maxPerWindow = maxPerWindow;
  }
  pace() {
    return { minIntervalMs: this.minIntervalMs, windowMs: this.windowMs, maxPerWindow: this.maxPerWindow };
  }
  async acquire() {
    for (; ; ) {
      const now = Date.now();
      this.timestamps = this.timestamps.filter((t) => now - t < this.windowMs);
      const last = this.timestamps.length > 0 ? this.timestamps[this.timestamps.length - 1] : 0;
      const waitInterval = this.timestamps.length > 0 ? Math.max(0, last + this.minIntervalMs - now) : 0;
      const waitWindow = this.timestamps.length >= this.maxPerWindow ? Math.max(0, this.timestamps[0] + this.windowMs - now) : 0;
      const wait = Math.max(waitInterval, waitWindow);
      if (wait === 0) {
        this.timestamps.push(now);
        return;
      }
      await sleep(wait);
    }
  }
};
var BackoffLimiter = class extends RateLimiter {
  constructor(fast, safe, holdMs) {
    super(fast.minIntervalMs, fast.windowMs, fast.maxPerWindow);
    this.fast = fast;
    this.safe = safe;
    this.holdMs = holdMs;
  }
  fast;
  safe;
  holdMs;
  holdUntil = 0;
  pausedUntil = 0;
  async acquire() {
    const now = Date.now();
    if (this.holdUntil !== 0 && now >= this.holdUntil) {
      this.holdUntil = 0;
      this.configure(this.fast.minIntervalMs, this.fast.windowMs, this.fast.maxPerWindow);
    }
    if (now < this.pausedUntil) await sleep(this.pausedUntil - now);
    return super.acquire();
  }
  /** The venue said 429: slow down for `holdMs`, and send nothing until `retryAfterMs` passes. */
  throttled(retryAfterMs2 = 0) {
    const now = Date.now();
    const wait = Number.isFinite(retryAfterMs2) && retryAfterMs2 > 0 ? Math.min(retryAfterMs2, 6e4) : 0;
    this.pausedUntil = Math.max(this.pausedUntil, now + wait);
    this.holdUntil = now + Math.max(this.holdMs, wait);
    this.configure(this.safe.minIntervalMs, this.safe.windowMs, this.safe.maxPerWindow);
  }
  isThrottled() {
    return this.holdUntil !== 0 && Date.now() < this.holdUntil;
  }
};
var HealthTracker = class {
  constructor(venue, source, staleMs) {
    this.venue = venue;
    this.source = source;
    this.staleMs = staleMs;
  }
  venue;
  source;
  staleMs;
  lastSuccessTs = null;
  lastError = null;
  ok() {
    this.lastSuccessTs = Date.now();
    this.lastError = null;
  }
  fail(err) {
    this.lastError = err instanceof Error ? err.message : String(err);
  }
  snapshot() {
    const now = Date.now();
    let status;
    if (this.lastSuccessTs == null) {
      status = this.lastError != null ? "error" : "unknown";
    } else if (now - this.lastSuccessTs > this.staleMs) {
      status = this.lastError != null ? "error" : "stale";
    } else {
      status = "ok";
    }
    return {
      venue: this.venue,
      source: this.source,
      status,
      lastSuccessTs: this.lastSuccessTs,
      lastError: this.lastError
    };
  }
};
var DeadlineError = class extends Error {
  name = "TimeoutError";
};
function isTimeout(err) {
  return err?.name === "TimeoutError";
}
function withDeadline(work, ms, what) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineError(`${what}: no answer within ${ms} ms`)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
var FETCH_TIMEOUT_MS = 8e3;
function fetchWithTimeout(input, init = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  return fetch(input, { ...init, signal });
}
var ListedUnderlyings = class {
  constructor(load, ttlMs) {
    this.load = load;
    this.ttlMs = ttlMs;
  }
  load;
  ttlMs;
  set = null;
  ts = 0;
  inflight = null;
  async has(symbol, now = Date.now()) {
    if (this.set == null || now - this.ts >= this.ttlMs) {
      this.inflight ??= this.load().then((list2) => {
        this.set = new Set(list2);
        this.ts = Date.now();
      }).catch(() => {
        if (this.set) this.ts = Date.now();
      }).finally(() => {
        this.inflight = null;
      });
      await this.inflight;
    }
    return this.set ? this.set.has(symbol) : null;
  }
};

// src/adapters/derive.ts
var INSTRUMENT_NAME_RE = /^([A-Z0-9]+)-(\d{8})-([\d_]+)-([CP])(?:-\d+)?$/;
var INSTRUMENT_CACHE_TTL_MS = 60 * 60 * 1e3;
var FEED_CACHE_TTL_MS = 5 * 60 * 1e3;
var DERIVE_SAFE_PACE = { minIntervalMs: 210, windowMs: 5e3, maxPerWindow: 24 };
var DERIVE_BUDGET_SHARE = 0.8;
var DERIVE_BUDGET_RECHECK_MS = 10 * 6e4;
function paceForBudget(windowPoints) {
  if (windowPoints == null || !Number.isFinite(windowPoints)) return { ...DERIVE_SAFE_PACE };
  const max = Math.floor(windowPoints * DERIVE_BUDGET_SHARE);
  if (max <= DERIVE_SAFE_PACE.maxPerWindow) return { ...DERIVE_SAFE_PACE };
  return { minIntervalMs: Math.ceil(DERIVE_SAFE_PACE.windowMs / max), windowMs: DERIVE_SAFE_PACE.windowMs, maxPerWindow: max };
}
var DERIVE_LEGACY_BACKOFF_MS = 10 * 60 * 1e3;
function toNum(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}
function toPx(v) {
  const n = toNum(v);
  return n != null && n > 0 ? n : null;
}
function parseDeriveInstrumentName(name) {
  const m = INSTRUMENT_NAME_RE.exec(name.trim().toUpperCase());
  if (!m) return null;
  const strike = Number(m[3].replace("_", "."));
  if (!Number.isFinite(strike) || strike <= 0) return null;
  return {
    underlying: m[1],
    expiryDate: m[2],
    strike,
    kind: m[4] === "C" ? "call" : "put"
  };
}
function toMs(v) {
  const n = toNum(v);
  if (n == null || n <= 0) return null;
  return n < 1e12 ? n * 1e3 : n;
}
function expiryDateToTs(expiryDate) {
  const y = Number(expiryDate.slice(0, 4));
  const mo = Number(expiryDate.slice(4, 6));
  const d = Number(expiryDate.slice(6, 8));
  return Date.UTC(y, mo - 1, d, 8, 0, 0);
}
function mapDeriveTicker(instrumentName, raw, source) {
  const op = raw.option_pricing ?? {};
  const futureSettled = DERIVE_FUTURE_SETTLED.has(instrumentName.split("-")[0]);
  return {
    venue: "derive",
    instrumentId: instrumentName,
    ts: toMs(raw.t) ?? Date.now(),
    bid: toPx(raw.b),
    bidSize: toPx(raw.B),
    ask: toPx(raw.a),
    askSize: toPx(raw.A),
    mark: toNum(op.m) ?? toNum(raw.M),
    indexPrice: toPx(raw.I),
    iv: toNum(op.i),
    ivSource: "market",
    greeks: {
      delta: toNum(op.d),
      gamma: toNum(op.g),
      vega: toNum(op.v),
      theta: toNum(op.t),
      rho: toNum(op.r)
    },
    forward: toNum(op.f),
    discountFactor: toNum(op.df),
    openInterest: toNum(raw.stats?.oi),
    source,
    ...futureSettled ? { flags: ["wrapper_basis"] } : {}
  };
}
function mapInstrument(raw) {
  const name = raw.instrument_name;
  if (!name || raw.is_active === false) return null;
  const parsed = parseDeriveInstrumentName(name);
  if (!parsed) return null;
  const detailsTs = toMs(raw.option_details?.expiry);
  const detailsStrike = toNum(raw.option_details?.strike);
  return {
    venue: "derive",
    instrumentId: name,
    underlying: parsed.underlying,
    expiryTs: detailsTs ?? expiryDateToTs(parsed.expiryDate),
    expiryDate: parsed.expiryDate,
    strike: detailsStrike != null && detailsStrike > 0 ? detailsStrike : parsed.strike,
    kind: parsed.kind
  };
}
var DeriveHttpClient = class {
  constructor(baseUrl, limiter, onError) {
    this.baseUrl = baseUrl;
    this.limiter = limiter;
    this.onError = onError;
  }
  baseUrl;
  limiter;
  onError;
  async call(method, params = {}) {
    await this.limiter.acquire();
    let res;
    try {
      res = await fetchWithTimeout(`${this.baseUrl}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params)
      });
    } catch (err) {
      this.onError?.(err);
      throw new Error(`Derive ${method}: network error (${String(err)})`);
    }
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      this.onError?.(new Error(text.slice(0, 200)));
      throw new Error(`Derive ${method}: non-JSON response (${res.status})`);
    }
    if (!res.ok || json.error) {
      const msg = json.error?.message ?? json.error?.data ?? text.slice(0, 200);
      this.onError?.(new Error(String(msg)));
      throw new Error(`Derive ${method}: ${res.status} ${String(msg)}`);
    }
    return json.result ?? json;
  }
};
var DeriveAdapter = class {
  venue = "derive";
  client;
  legacy;
  /** Same limiter, no health hook: an RFQ-prints read failing says nothing about the chain. */
  publicClient;
  health = new HealthTracker("derive", "derive:v3-rest", 9e4);
  legacyHealth = new HealthTracker("derive", "derive:legacy-rest", 9e4);
  bookSource;
  legacyRetryAt = 0;
  limiter;
  budgetCheckedAt = 0;
  instrumentCache = /* @__PURE__ */ new Map();
  feedCache = /* @__PURE__ */ new Map();
  constructor(opts) {
    const limiter = new RateLimiter(DERIVE_SAFE_PACE.minIntervalMs, DERIVE_SAFE_PACE.windowMs, DERIVE_SAFE_PACE.maxPerWindow);
    this.limiter = limiter;
    this.client = new DeriveHttpClient(opts.baseUrl, limiter, (e) => {
      this.health.fail(e);
      this.onClientError(e);
    });
    this.legacy = new DeriveHttpClient(opts.legacyUrl, limiter, (e) => this.legacyHealth.fail(e));
    this.publicClient = new DeriveHttpClient(opts.baseUrl, limiter);
    this.bookSource = opts.bookSource;
  }
  /** Latest public option fills for a currency, newest first (rfqPrints.ts, row 126). Carries wallets: parse, never keep raw. */
  publicTradeHistory(currency, pageSize = 100) {
    return this.publicClient.call("public/get_trade_history", { currency, instrument_type: "option", page_size: pageSize });
  }
  /** One option's public fills, newest first (rfqFlips.ts, row 128). An RFQ's other legs are not in it. Carries wallets. */
  instrumentTradeHistory(instrumentId) {
    return this.publicClient.call("public/get_trade_history", { instrument_name: instrumentId, page_size: 100 });
  }
  /** A currency's public option fills at one timestamp: every leg of an RFQ filled then (row 128). Carries wallets. */
  optionTradesAt(currency, ts) {
    return this.publicClient.call("public/get_trade_history", { currency, instrument_type: "option", from_timestamp: ts, to_timestamp: ts, page_size: 100 });
  }
  getHealth() {
    return this.health.snapshot();
  }
  getLegacyHealth() {
    return this.legacyHealth.snapshot();
  }
  /** Current request pace (per window); see `paceForBudget`. */
  pace() {
    return this.limiter.pace();
  }
  /**
   * Re-reads the live public budget when due, without blocking the caller: calls already
   * waiting on the limiter pick up the new pace. A failed read keeps the current pace.
   */
  calibrate() {
    const now = Date.now();
    if (now - this.budgetCheckedAt < DERIVE_BUDGET_RECHECK_MS) return;
    this.budgetCheckedAt = now;
    void this.client.call("public/getRateLimits").then((r) => {
      const b2 = r.remaining_non_matching;
      const points = b2 && typeof b2.remainingPoints === "number" ? b2.remainingPoints + (b2.consumedPoints ?? 0) : null;
      const pace = paceForBudget(points);
      const prev = this.limiter.pace();
      this.limiter.configure(pace.minIntervalMs, pace.windowMs, pace.maxPerWindow);
      if (prev.maxPerWindow !== pace.maxPerWindow) {
        console.log(`[derive] live budget ${points ?? "?"} per 5 s \u2192 pacing ${pace.maxPerWindow} per 5 s`);
      }
    }).catch(() => {
    });
  }
  /** A rate-limit refusal drops straight to the docs-safe pace until the next budget read. */
  onClientError(err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/rate limit/i.test(msg)) return;
    if (this.limiter.pace().maxPerWindow !== DERIVE_SAFE_PACE.maxPerWindow) {
      console.warn(`[derive] rate-limited (${msg.slice(0, 80)}) \u2192 back to ${DERIVE_SAFE_PACE.maxPerWindow} per 5 s`);
    }
    this.limiter.configure(DERIVE_SAFE_PACE.minIntervalMs, DERIVE_SAFE_PACE.windowMs, DERIVE_SAFE_PACE.maxPerWindow);
    this.budgetCheckedAt = Date.now();
  }
  async getInstruments(underlying) {
    this.calibrate();
    const cached = this.instrumentCache.get(underlying);
    if (cached && Date.now() - cached.ts < INSTRUMENT_CACHE_TTL_MS) return cached.rows;
    const rows = [];
    let page = 1;
    let numPages = 1;
    do {
      let res;
      try {
        res = await this.client.call(
          "public/get_all_instruments",
          { instrument_type: "option", expired: false, currency: underlying, page, page_size: 1e3 }
        );
      } catch (err) {
        if (!(err instanceof Error && err.message.includes("Instrument not found"))) throw err;
        this.instrumentCache.set(underlying, { ts: Date.now(), rows: [] });
        return [];
      }
      for (const raw of res.instruments ?? []) {
        const inst = mapInstrument(raw);
        if (inst && inst.underlying === underlying) rows.push(inst);
      }
      numPages = Math.max(1, toNum(res.pagination?.num_pages) ?? 1);
      page++;
    } while (page <= numPages);
    rows.sort((a, b2) => a.expiryTs - b2.expiryTs || a.strike - b2.strike);
    this.instrumentCache.set(underlying, { ts: Date.now(), rows });
    this.health.ok();
    return rows;
  }
  async getTickers(underlying, expiryDate) {
    this.calibrate();
    const params = {
      instrument_type: "option",
      currency: underlying,
      expiry_date: Number(expiryDate)
    };
    const v3 = await this.client.call(
      "public/get_tickers",
      params
    );
    this.health.ok();
    let entries = Object.entries(v3.tickers ?? {});
    const v3BooksEmpty = entries.every(([, t]) => !toPx(t.b) && !toPx(t.a));
    const askLegacy = this.bookSource === "legacy" || this.bookSource === "merge" && v3BooksEmpty && Date.now() >= this.legacyRetryAt;
    if (askLegacy && entries.length > 0) {
      try {
        const legacy = await this.legacy.call(
          "public/get_tickers",
          params
        );
        this.legacyHealth.ok();
        const legacyEntries = Object.entries(legacy.tickers ?? {});
        if (legacyEntries.length > 0) {
          if (this.bookSource === "legacy") {
            entries = legacyEntries;
          } else {
            const legacyMap = new Map(legacyEntries);
            entries = entries.map(([name, t]) => {
              const lt = legacyMap.get(name);
              if (!lt) return [name, t];
              const v3BookEmpty = !toPx(t.b) && !toPx(t.a);
              const legacyBookLive = toPx(lt.b) != null || toPx(lt.a) != null;
              if (v3BookEmpty && legacyBookLive) {
                return [name, { ...t, b: lt.b, B: lt.B, a: lt.a, A: lt.A, stats: lt.stats ?? t.stats }];
              }
              return [name, t];
            });
          }
        }
      } catch {
        this.legacyRetryAt = Date.now() + DERIVE_LEGACY_BACKOFF_MS;
      }
    }
    return entries.map(
      ([name, raw]) => mapDeriveTicker(name, raw, this.bookSource === "legacy" ? "derive:legacy-rest" : "derive:v3-rest")
    );
  }
  async getTicker(instrumentId) {
    const parsed = parseDeriveInstrumentName(instrumentId);
    if (!parsed) return null;
    const quotes = await this.getTickers(parsed.underlying, parsed.expiryDate);
    return quotes.find((q) => q.instrumentId === instrumentId) ?? null;
  }
  async getSVISlices(underlying) {
    const feeds = await this.getFeeds(underlying);
    const byExpiry = feeds.vol_data?.[underlying] ?? {};
    const slices = [];
    for (const entry of Object.values(byExpiry)) {
      const svi = entry.vol_data ?? {};
      const expiryTs = toMs(entry.expiry);
      const fwd = toNum(svi.SVI_fwd);
      const refTau = toNum(svi.SVI_refTau);
      const a = toNum(svi.SVI_a);
      const b2 = toNum(svi.SVI_b);
      const m = toNum(svi.SVI_m);
      const rho = toNum(svi.SVI_rho);
      const sigma = toNum(svi.SVI_sigma);
      if (expiryTs == null || fwd == null || fwd <= 0 || refTau == null || refTau <= 0 || a == null || b2 == null || m == null || rho == null || sigma == null) {
        continue;
      }
      slices.push({
        expiryTs,
        currency: entry.currency ?? underlying,
        refTau,
        forward: fwd,
        a,
        b: b2,
        m,
        rho,
        sigma,
        ts: toMs(entry.timestamp) ?? void 0,
        confidence: toNum(entry.confidence)
      });
    }
    slices.sort((a, b2) => a.expiryTs - b2.expiryTs);
    return slices;
  }
  async getIVSurface(underlying) {
    const slices = await this.getSVISlices(underlying);
    const points = [];
    for (const slice of slices) {
      for (const { strike, iv } of sampleSviSlice(slice)) {
        points.push({
          venue: "derive",
          underlying,
          expiryTs: slice.expiryTs,
          strike,
          iv,
          forward: slice.forward,
          source: "derive:svi-signed-feed"
        });
      }
    }
    return points;
  }
  async getMarketState(underlying) {
    const feeds = await this.getFeeds(underlying);
    const spot = toPx(feeds.spot_data?.[underlying]?.price);
    if (spot == null) return null;
    return {
      venue: "derive",
      underlying,
      spot,
      ts: Date.now(),
      source: "derive:svi-signed-feed"
    };
  }
  async getFeeds(underlying) {
    const cached = this.feedCache.get(underlying);
    if (cached && Date.now() - cached.ts < FEED_CACHE_TTL_MS) return cached.feeds;
    const feeds = await this.client.call("public/get_latest_signed_feeds", {
      currency: underlying
    });
    this.health.ok();
    this.feedCache.set(underlying, { ts: Date.now(), feeds });
    return feeds;
  }
};

// src/adapters/coincall.ts
var COINCALL_BASE_URL = "https://api.coincall.com";
var INSTRUMENT_CACHE_TTL_MS2 = 10 * 6e4;
var SNAPSHOT_FRESH_MS = 2e4;
var SNAPSHOT_ATTEMPTS = 3;
var SNAPSHOT_MEMORY_MS = 10 * 6e4;
var LISTING_TTL_MS = 30 * 6e4;
var SYMBOL_RE = /^([A-Z0-9]+)USD-(\d{1,2})([A-Z]{3})(\d{2})-([\d.]+)-([CP])$/;
function snapshotFingerprint(data) {
  return data.flatMap((e) => [e.callOption, e.putOption]).map((o) => o ? `${o.symbol}:${o.markPrice}:${o.bid}:${o.ask}:${o.underlyingPrice}` : "-").join("|");
}
var num2 = (v) => typeof v === "number" && Number.isFinite(v) ? v : null;
var px = (v) => {
  const n = num2(v);
  return n != null && n > 0 ? n : null;
};
function expiryDateOf(ts) {
  return new Date(ts).toISOString().slice(0, 10).replace(/-/g, "");
}
function mapCoincallInstrument(raw, underlying) {
  const m = raw.symbolName ? SYMBOL_RE.exec(raw.symbolName) : null;
  if (!m || raw.isActive === false || m[1] !== underlying) return null;
  const expiryTs = num2(raw.expirationTimestamp);
  const strike = num2(raw.strike) ?? Number(m[5]);
  if (expiryTs == null || !Number.isFinite(strike)) return null;
  return {
    venue: "coincall",
    instrumentId: raw.symbolName,
    underlying,
    expiryTs,
    expiryDate: expiryDateOf(expiryTs),
    strike,
    kind: m[6] === "C" ? "call" : "put"
  };
}
function mapCoincallOption(raw, ts) {
  if (!raw.symbol) return null;
  return {
    venue: "coincall",
    instrumentId: raw.symbol,
    ts,
    bid: px(raw.bid),
    bidSize: px(raw.bid) != null ? num2(raw.bidSize) : null,
    ask: px(raw.ask),
    askSize: px(raw.ask) != null ? num2(raw.askSize) : null,
    mark: num2(raw.markPrice),
    indexPrice: px(raw.underlyingPrice),
    iv: px(raw.markIv),
    ivSource: "market",
    greeks: { delta: num2(raw.delta), gamma: num2(raw.gamma), vega: num2(raw.vega), theta: num2(raw.theta), rho: num2(raw.rho) },
    openInterest: num2(raw.openInterest),
    source: "coincall:rest"
  };
}
var CoincallAdapter = class {
  constructor(baseUrl = COINCALL_BASE_URL) {
    this.baseUrl = baseUrl;
  }
  baseUrl;
  venue = "coincall";
  health = new HealthTracker("coincall", "coincall:rest", 9e4);
  // Undocumented limits: stay well under the documented 10 req / 2 s on config endpoints.
  limiter = new RateLimiter(250, 2e3, 5);
  instrumentCache = /* @__PURE__ */ new Map();
  /** underlying → snapshot fingerprint → when it was first served. */
  snapshotsSeen = /* @__PURE__ */ new Map();
  /** Option bases from `/open/public/config/v1` (`data.optionConfig[*].base`). */
  listed = new ListedUnderlyings(async () => {
    const env = await this.get("/open/public/config/v1");
    const cfg = env.code === 0 ? env.data?.optionConfig : void 0;
    if (!cfg || typeof cfg !== "object") throw new Error(`Coincall config: code ${env.code}`);
    const bases = Object.values(cfg).flatMap((o) => typeof o?.base === "string" ? [o.base] : []);
    if (bases.length === 0) throw new Error("Coincall config: no option bases");
    return bases;
  }, LISTING_TTL_MS);
  getHealth() {
    return this.health.snapshot();
  }
  async get(path) {
    await this.limiter.acquire();
    const res = await fetchWithTimeout(`${this.baseUrl}${path}`, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`Coincall ${path}: HTTP ${res.status}`);
    return await res.json();
  }
  async getInstruments(underlying) {
    const cached = this.instrumentCache.get(underlying);
    if (cached && Date.now() - cached.ts < INSTRUMENT_CACHE_TTL_MS2) return cached.list;
    const env = await this.get(`/open/option/getInstruments/${underlying}`);
    const list2 = env.code === 0 && Array.isArray(env.data) ? env.data.map((r) => mapCoincallInstrument(r, underlying)).filter((i) => i != null) : [];
    if (env.code !== 0 && env.code !== 40034) throw new Error(`Coincall instruments ${underlying}: code ${env.code} ${env.msg ?? ""}`);
    this.instrumentCache.set(underlying, { ts: Date.now(), list: list2 });
    return list2;
  }
  async getChain(underlying) {
    try {
      if (await this.listed.has(underlying) === false) {
        this.health.ok();
        return { instruments: [], quotes: [] };
      }
      const instruments = await this.getInstruments(underlying);
      if (instruments.length === 0) {
        this.health.ok();
        return { instruments, quotes: [] };
      }
      const { data, ts } = await this.freshestChain(underlying);
      const stale = Date.now() - ts > SNAPSHOT_FRESH_MS;
      const quotes = [];
      for (const entry of data) {
        for (const raw of [entry.callOption, entry.putOption]) {
          const q = raw ? mapCoincallOption(raw, ts) : null;
          if (q && stale) q.flags = [...q.flags ?? [], "stale"];
          if (q) quotes.push(q);
        }
      }
      this.health.ok();
      return { instruments, quotes };
    } catch (err) {
      this.health.fail(err);
      throw err;
    }
  }
  /** The newest snapshot within SNAPSHOT_ATTEMPTS reads, with when it first appeared. */
  async freshestChain(underlying) {
    const seen = this.snapshotsSeen.get(underlying) ?? /* @__PURE__ */ new Map();
    this.snapshotsSeen.set(underlying, seen);
    let best = null;
    for (let i = 0; i < SNAPSHOT_ATTEMPTS; i++) {
      const env = await this.get(`/open/option/get/v1/${underlying}USD`);
      if (env.code !== 0 || !Array.isArray(env.data)) throw new Error(`Coincall chain ${underlying}: code ${env.code} ${env.msg ?? ""}`);
      const now = Date.now();
      const fp = snapshotFingerprint(env.data);
      const first = seen.get(fp) ?? now;
      seen.set(fp, first);
      if (best == null || first > best.ts) best = { data: env.data, ts: first };
      if (now - best.ts <= SNAPSHOT_FRESH_MS) break;
    }
    for (const [fp, t] of seen) if (Date.now() - t > SNAPSHOT_MEMORY_MS) seen.delete(fp);
    return best;
  }
  async getTicker(instrumentId) {
    const underlying = SYMBOL_RE.exec(instrumentId)?.[1];
    if (!underlying) return null;
    const { quotes } = await this.getChain(underlying);
    return quotes.find((q) => q.instrumentId === instrumentId) ?? null;
  }
  async getIVSurface(underlying) {
    const { instruments, quotes } = await this.getChain(underlying);
    const byId = new Map(quotes.map((q) => [q.instrumentId, q]));
    return instruments.flatMap((i) => {
      const q = byId.get(i.instrumentId);
      return q?.iv != null ? [{ venue: "coincall", underlying, expiryTs: i.expiryTs, strike: i.strike, iv: q.iv, forward: null, source: "coincall:rest" }] : [];
    });
  }
};

// src/adapters/hypercall.ts
var HYPERCALL_BASE_URL = "https://api.hypercall.xyz";
var HYPERCALL_LISTING_TTL_MS = 10 * 6e4;
var HYPERCALL_FAST_PACE = { minIntervalMs: 200, windowMs: 2e3, maxPerWindow: 10 };
var HYPERCALL_SAFE_PACE = { minIntervalMs: 250, windowMs: 2e3, maxPerWindow: 5 };
var NAME_RE = /^([A-Z0-9]+)-(\d{8})-([\d.]+)-([CP])$/;
var HYPERCALL_SYMBOLS = { US500: "SP500", US100: "XYZ100", XAUT: "GOLD" };
var HYPERCALL_FLAGS = { XAUT: ["wrapper_basis"] };
var num3 = (v) => {
  const x = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(x) ? x : null;
};
var pos = (v) => {
  const x = num3(v);
  return x != null && x > 0 ? x : null;
};
var quoteFlags = (own, fixed) => {
  const all = [...own, ...fixed ?? []];
  return all.length > 0 ? all : void 0;
};
function mapHypercallSummary(raw, underlying, symbol = HYPERCALL_SYMBOLS[underlying] ?? underlying) {
  const m = raw.instrument_name ? NAME_RE.exec(raw.instrument_name) : null;
  const expiryTs = num3(raw.expiration_timestamp);
  if (!m || m[1] !== symbol || expiryTs == null) return null;
  const instrument = {
    venue: "hypercall",
    instrumentId: raw.instrument_name,
    underlying,
    expiryTs,
    expiryDate: m[2],
    strike: Number(m[3]),
    kind: m[4] === "C" ? "call" : "put"
  };
  let bid = null;
  let bidSize = null;
  let ask = null;
  let askSize = null;
  let ts = null;
  const wallets = /* @__PURE__ */ new Set();
  for (const q of raw.rfq_provider_quotes ?? []) {
    const b2 = pos(q.bid_price);
    const a = pos(q.ask_price);
    if (b2 == null && a == null) continue;
    if (q.wallet) wallets.add(q.wallet.toLowerCase());
    if (b2 != null && (bid == null || b2 > bid)) {
      bid = b2;
      bidSize = num3(q.max_bid_size);
    }
    if (a != null && (ask == null || a < ask)) {
      ask = a;
      askSize = num3(q.max_ask_size);
    }
    const u = num3(q.updated_at);
    if (u != null) ts = ts == null ? u : Math.min(ts, u);
  }
  const g = raw.greeks ?? {};
  const quote = {
    venue: "hypercall",
    instrumentId: instrument.instrumentId,
    // The OLDEST contributing maker update: a stale maker must read stale.
    ts: ts ?? Date.now(),
    bid,
    bidSize,
    ask,
    askSize,
    mark: pos(raw.mark_price),
    theoreticalPrice: pos(raw.theoretical_price),
    indexPrice: pos(raw.underlying_price),
    iv: pos(raw.mark_iv),
    ivSource: "model",
    greeks: { delta: num3(g.delta), gamma: num3(g.gamma), vega: num3(g.vega), theta: num3(g.theta), rho: num3(g.rho) },
    openInterest: num3(raw.open_interest),
    source: "hypercall:rfq",
    flags: quoteFlags(wallets.size === 1 ? ["single_maker"] : [], HYPERCALL_FLAGS[underlying])
  };
  return { instrument, quote };
}
var HypercallAdapter = class {
  constructor(baseUrl = HYPERCALL_BASE_URL) {
    this.baseUrl = baseUrl;
  }
  baseUrl;
  venue = "hypercall";
  health = new HealthTracker("hypercall", "hypercall:rfq", 9e4);
  // Docs give per-wallet read limits (default 600/min) and 429 + Retry-After; public reads carry no
  // X-RateLimit headers. Half the default tier, 2.5/s after a 429 (row 115).
  limiter = new BackoffLimiter(HYPERCALL_FAST_PACE, HYPERCALL_SAFE_PACE, 10 * 6e4);
  listing = null;
  getHealth() {
    return this.health.snapshot();
  }
  /**
   * Underlyings Hypercall lists (`GET /markets` → `data[].underlying`, cached
   * 10 min, one read shared by concurrent callers). Null when the listing is
   * unavailable or empty — callers then query every underlying as before.
   * Without it every unlisted underlying (most stocks, SOL, ZEC) costs a
   * rate-limited options-summary read each cycle (DATA_SOURCES row 80).
   */
  listedUnderlyings() {
    if (this.listing && Date.now() - this.listing.ts < HYPERCALL_LISTING_TTL_MS) return this.listing.read;
    const previous = this.listing?.read ?? Promise.resolve(null);
    const read = (async () => {
      try {
        await this.limiter.acquire();
        const res = await fetchWithTimeout(`${this.baseUrl}/markets`, { headers: { Accept: "application/json" } });
        if (!res.ok) return previous;
        const body = await res.json();
        const names = Array.isArray(body.data) ? body.data.map((m) => m?.underlying).filter((u) => typeof u === "string" && u.length > 0) : [];
        return names.length > 0 ? new Set(names) : previous;
      } catch {
        return previous;
      }
    })();
    this.listing = { ts: Date.now(), read };
    return read;
  }
  async getChain(underlying) {
    const symbol = HYPERCALL_SYMBOLS[underlying] ?? underlying;
    try {
      const listed2 = await this.listedUnderlyings();
      if (listed2 && !listed2.has(symbol)) {
        this.health.ok();
        return { instruments: [], quotes: [] };
      }
      await this.limiter.acquire();
      const res = await fetchWithTimeout(
        `${this.baseUrl}/options-summary?currency=${encodeURIComponent(symbol)}&kind=option&include_rfq_provider_quotes=true`,
        { headers: { Accept: "application/json", "Accept-Encoding": "gzip" } }
      );
      if (res.status === 429) this.limiter.throttled(Number(res.headers.get("retry-after")) * 1e3);
      if (!res.ok) throw new Error(`Hypercall options-summary ${underlying}: HTTP ${res.status}`);
      const body = await res.json();
      if (!Array.isArray(body.result)) throw new Error(`Hypercall options-summary ${underlying}: no result array`);
      const instruments = [];
      const quotes = [];
      for (const raw of body.result) {
        const mapped = mapHypercallSummary(raw, underlying, symbol);
        if (!mapped) continue;
        instruments.push(mapped.instrument);
        quotes.push(mapped.quote);
      }
      this.health.ok();
      return { instruments, quotes };
    } catch (err) {
      this.health.fail(err);
      throw err;
    }
  }
  async getInstruments(underlying) {
    return (await this.getChain(underlying)).instruments;
  }
  async getTicker(instrumentId) {
    const symbol = NAME_RE.exec(instrumentId)?.[1];
    if (!symbol) return null;
    const underlying = Object.keys(HYPERCALL_SYMBOLS).find((u) => HYPERCALL_SYMBOLS[u] === symbol) ?? symbol;
    return (await this.getChain(underlying)).quotes.find((q) => q.instrumentId === instrumentId) ?? null;
  }
  async getIVSurface(underlying) {
    const { instruments, quotes } = await this.getChain(underlying);
    return instruments.flatMap(
      (i, k) => quotes[k]?.iv != null ? [{ venue: "hypercall", underlying, expiryTs: i.expiryTs, strike: i.strike, iv: quotes[k].iv, forward: null, source: "hypercall:rfq" }] : []
    );
  }
};

// src/adapters/callput.ts
var CALLPUT_FEED_URL = "https://app.callput.app/snapshots/base/market-data.json";
var CALLPUT_DEFAULT_MIN_INTERVAL_MS = 6e4;
var NAME_RE2 = /^([A-Z0-9]+)-(\d{1,2})([A-Z]{3})(\d{2})-([\d.]+)-([CP])$/;
var num4 = (v) => {
  const x = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(x) ? x : null;
};
var pos2 = (v) => {
  const x = num4(v);
  return x != null && x > 0 ? x : null;
};
function mapCallputChain(feed, underlying) {
  const instruments = [];
  const quotes = [];
  const market = feed.data?.market?.[underlying];
  const ts = num4(feed.timestamp) ?? Date.now();
  const spot = pos2(feed.data?.spotIndices?.[underlying]);
  const forward = pos2(feed.data?.futuresIndices?.[underlying]);
  for (const byKind of Object.values(market?.options ?? {})) {
    for (const raw of [...byKind.call ?? [], ...byKind.put ?? []]) {
      const m = raw.instrument ? NAME_RE2.exec(raw.instrument) : null;
      const expirySec = num4(raw.expiry);
      if (!m || m[1] !== underlying || expirySec == null) continue;
      const expiryTs = expirySec * 1e3;
      const instrument = {
        venue: "callput",
        instrumentId: raw.instrument,
        underlying,
        expiryTs,
        expiryDate: new Date(expiryTs).toISOString().slice(0, 10).replace(/-/g, ""),
        strike: num4(raw.strikePrice) ?? Number(m[5]),
        kind: m[6] === "C" ? "call" : "put"
      };
      const mark = pos2(raw.markPrice);
      const rpBuy = num4(raw.riskPremiumRateForBuy);
      const rpSell = num4(raw.riskPremiumRateForSell);
      const tradable = raw.isOptionAvailable !== false && mark != null;
      instruments.push(instrument);
      quotes.push({
        venue: "callput",
        instrumentId: instrument.instrumentId,
        ts,
        bid: tradable && rpSell != null ? pos2(mark * (1 - rpSell)) : null,
        bidSize: null,
        ask: tradable && rpBuy != null ? pos2(mark * (1 + rpBuy)) : null,
        askSize: null,
        mark,
        indexPrice: spot,
        forward,
        iv: pos2(raw.markIv),
        ivSource: "model",
        greeks: { delta: num4(raw.delta), gamma: num4(raw.gamma), vega: num4(raw.vega), theta: num4(raw.theta), rho: null },
        openInterest: num4(raw.openInterest),
        source: "callput:s3-feed",
        flags: ["indicative_quote", "spread_only"]
      });
    }
  }
  return { instruments, quotes };
}
var CallputAdapter = class {
  /**
   * A longer interval saves bandwidth (~4 MB/read) but quotes keep the
   * feed's own timestamp, so between reads they age into `stale` like any
   * venue — deliberately not exempted (a minutes-old indicative price must
   * not show as a best venue).
   */
  constructor(feedUrl = CALLPUT_FEED_URL, minIntervalMs = CALLPUT_DEFAULT_MIN_INTERVAL_MS) {
    this.feedUrl = feedUrl;
    this.minIntervalMs = minIntervalMs;
    this.health = new HealthTracker("callput", "callput:s3-feed", 3 * minIntervalMs);
  }
  feedUrl;
  minIntervalMs;
  venue = "callput";
  health;
  feed = null;
  fetchedAt = 0;
  etag = null;
  inflight = null;
  getHealth() {
    return this.health.snapshot();
  }
  /** One shared read for every underlying; conditional GET skips the body when unchanged. */
  async getFeed() {
    if (this.feed && Date.now() - this.fetchedAt < this.minIntervalMs) return this.feed;
    this.inflight ??= (async () => {
      try {
        const res = await fetchWithTimeout(
          this.feedUrl,
          { headers: { Accept: "application/json", ...this.etag && this.feed ? { "If-None-Match": this.etag } : {} } },
          2e4
        );
        if (res.status === 304 && this.feed) {
          this.fetchedAt = Date.now();
          return this.feed;
        }
        if (!res.ok) throw new Error(`Callput feed: HTTP ${res.status}`);
        this.feed = await res.json();
        this.etag = res.headers.get("etag");
        this.fetchedAt = Date.now();
        return this.feed;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
  async getChain(underlying) {
    try {
      const chain = mapCallputChain(await this.getFeed(), underlying);
      this.health.ok();
      return chain;
    } catch (err) {
      this.health.fail(err);
      throw err;
    }
  }
  async getInstruments(underlying) {
    return (await this.getChain(underlying)).instruments;
  }
  async getTicker(instrumentId) {
    const underlying = NAME_RE2.exec(instrumentId)?.[1];
    if (!underlying) return null;
    return (await this.getChain(underlying)).quotes.find((q) => q.instrumentId === instrumentId) ?? null;
  }
  async getIVSurface(underlying) {
    const { instruments, quotes } = await this.getChain(underlying);
    return instruments.flatMap(
      (i, k) => quotes[k]?.iv != null ? [{ venue: "callput", underlying, expiryTs: i.expiryTs, strike: i.strike, iv: quotes[k].iv, forward: quotes[k].forward ?? null, source: "callput:s3-feed" }] : []
    );
  }
};

// src/adapters/deribit.ts
var DERIBIT_BASE_URL = "https://www.deribit.com/api/v2";
var DERIBIT_MAX_ENRICH = 20;
var NAME_RE3 = /^([A-Z]+)(_USDC)?-(\d{1,2})([A-Z]{3})(\d{2})-([\dd]+)-([CP])$/;
var MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
var num5 = (v) => typeof v === "number" && Number.isFinite(v) ? v : null;
var px2 = (v) => {
  const n = num5(v);
  return n != null && n > 0 ? n : null;
};
function deribitCurrency(underlying) {
  if (underlying === "BTC" || underlying === "ETH") return { currency: underlying, linear: false };
  if (underlying === "SOL") return { currency: "USDC", linear: true };
  return null;
}
function parseDeribitName(name, underlying) {
  const m = NAME_RE3.exec(name);
  if (!m || m[1] !== underlying) return null;
  const month = MONTHS.indexOf(m[4]);
  const strike = Number(m[6].replace("d", "."));
  if (month < 0 || !Number.isFinite(strike)) return null;
  const expiryTs = Date.UTC(2e3 + Number(m[5]), month, Number(m[3]), 8);
  return {
    venue: "deribit",
    instrumentId: name,
    underlying,
    expiryTs,
    expiryDate: new Date(expiryTs).toISOString().slice(0, 10).replace(/-/g, ""),
    strike,
    kind: m[7] === "C" ? "call" : "put"
  };
}
function mapDeribitSummary(raw, underlying) {
  const book = deribitCurrency(underlying);
  if (!book) return { instruments: [], quotes: [] };
  const instruments = [];
  const quotes = [];
  for (const r of raw.result ?? []) {
    const inst = r.instrument_name ? parseDeribitName(r.instrument_name, underlying) : null;
    if (!inst || r.instrument_name.includes("_USDC") !== book.linear) continue;
    const index = px2(r.estimated_delivery_price);
    const fx = book.linear ? 1 : index;
    if (fx == null) continue;
    const usd3 = (v) => {
      const p = px2(v);
      return p != null ? p * fx : null;
    };
    instruments.push(inst);
    quotes.push({
      venue: "deribit",
      instrumentId: inst.instrumentId,
      ts: num5(r.creation_timestamp) ?? Date.now(),
      bid: usd3(r.bid_price),
      bidSize: null,
      ask: usd3(r.ask_price),
      askSize: null,
      mark: num5(r.mark_price) != null ? num5(r.mark_price) * fx : null,
      indexPrice: index,
      forward: px2(r.underlying_price),
      iv: px2(r.mark_iv) != null ? px2(r.mark_iv) / 100 : null,
      ivSource: "market",
      openInterest: num5(r.open_interest),
      source: "deribit:rest"
    });
  }
  return { instruments, quotes };
}
var FUTURE_RE = /^([A-Z]+)-(\d{1,2})([A-Z]{3})(\d{2})$/;
function mapDeribitFutures(raw, underlying) {
  if (underlying !== "BTC" && underlying !== "ETH") return [];
  const out = [];
  for (const r of raw.result ?? []) {
    const m = r.instrument_name ? FUTURE_RE.exec(r.instrument_name) : null;
    const month = m ? MONTHS.indexOf(m[3]) : -1;
    if (!m || m[1] !== underlying || month < 0) continue;
    out.push({
      venue: "deribit",
      instrumentId: r.instrument_name,
      underlying,
      expiryTs: Date.UTC(2e3 + Number(m[4]), month, Number(m[2]), 8),
      bid: px2(r.bid_price),
      ask: px2(r.ask_price),
      mark: px2(r.mark_price),
      indexPrice: px2(r.estimated_delivery_price),
      ts: num5(r.creation_timestamp) ?? Date.now()
    });
  }
  return out;
}
function mapDeribitTicker(raw, linear) {
  const t = raw.result;
  if (!t?.instrument_name) return null;
  const index = px2(t.index_price);
  const fx = linear ? 1 : index;
  if (fx == null) return null;
  const bid = px2(t.best_bid_price);
  const ask = px2(t.best_ask_price);
  return {
    ts: num5(t.timestamp) ?? Date.now(),
    bid: bid != null ? bid * fx : null,
    bidSize: bid != null ? num5(t.best_bid_amount) : null,
    ask: ask != null ? ask * fx : null,
    askSize: ask != null ? num5(t.best_ask_amount) : null,
    mark: num5(t.mark_price) != null ? num5(t.mark_price) * fx : null,
    indexPrice: index,
    forward: px2(t.underlying_price),
    iv: px2(t.mark_iv) != null ? px2(t.mark_iv) / 100 : null,
    greeks: {
      delta: num5(t.greeks?.delta),
      gamma: num5(t.greeks?.gamma),
      vega: num5(t.greeks?.vega),
      theta: num5(t.greeks?.theta),
      rho: num5(t.greeks?.rho)
    }
  };
}
var DeribitAdapter = class {
  constructor(baseUrl = DERIBIT_BASE_URL) {
    this.baseUrl = baseUrl;
  }
  baseUrl;
  venue = "deribit";
  health = new HealthTracker("deribit", "deribit:rest", 9e4);
  // Public non-matching-engine requests are credit-limited (~20 req/s); stay ≤ 10 req/s.
  limiter = new RateLimiter(100, 1e3, 10);
  getHealth() {
    return this.health.snapshot();
  }
  async get(path) {
    await this.limiter.acquire();
    const res = await fetchWithTimeout(`${this.baseUrl}${path}`, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`Deribit ${path}: HTTP ${res.status}`);
    return await res.json();
  }
  async getChain(underlying) {
    const book = deribitCurrency(underlying);
    if (!book) return { instruments: [], quotes: [] };
    try {
      const raw = await this.get(`/public/get_book_summary_by_currency?currency=${book.currency}&kind=option`);
      if (!Array.isArray(raw.result)) throw new Error(`Deribit summary ${book.currency}: no result`);
      const chain = mapDeribitSummary(raw, underlying);
      this.health.ok();
      return chain;
    } catch (err) {
      this.health.fail(err);
      throw err;
    }
  }
  /**
   * Replace summary quotes (no sizes) with ticker reads (sizes), at most
   * DERIBIT_MAX_ENRICH per call. A failed ticker leaves that quote as it was
   * (size null → no clip total), never fails the cycle.
   */
  async enrichQuotes(quotes) {
    const out = [];
    for (const q of quotes.slice(0, DERIBIT_MAX_ENRICH)) {
      try {
        const raw = await this.get(`/public/ticker?instrument_name=${encodeURIComponent(q.instrumentId)}`);
        const t = mapDeribitTicker(raw, q.instrumentId.includes("_USDC"));
        out.push(t ? { ...q, ...t, source: "deribit:ticker" } : q);
      } catch (err) {
        console.warn(`[deribit] ticker ${q.instrumentId} failed:`, err instanceof Error ? err.message : err);
        out.push(q);
      }
    }
    return out.concat(quotes.slice(DERIBIT_MAX_ENRICH));
  }
  async getFutures(underlying) {
    if (underlying !== "BTC" && underlying !== "ETH") return [];
    const raw = await this.get(`/public/get_book_summary_by_currency?currency=${underlying}&kind=future`);
    return mapDeribitFutures(raw, underlying);
  }
  async getInstruments(underlying) {
    return (await this.getChain(underlying)).instruments;
  }
  async getTicker(instrumentId) {
    const underlying = NAME_RE3.exec(instrumentId)?.[1];
    if (!underlying) return null;
    const q = (await this.getChain(underlying)).quotes.find((x) => x.instrumentId === instrumentId);
    return q ? (await this.enrichQuotes([q]))[0] ?? null : null;
  }
  async getIVSurface(underlying) {
    const { instruments, quotes } = await this.getChain(underlying);
    const byId = new Map(quotes.map((q) => [q.instrumentId, q]));
    return instruments.flatMap((i) => {
      const q = byId.get(i.instrumentId);
      return q?.iv != null ? [{ venue: "deribit", underlying, expiryTs: i.expiryTs, strike: i.strike, iv: q.iv, forward: q.forward ?? null, source: "deribit:rest" }] : [];
    });
  }
};

// src/adapters/okx.ts
var OKX_BASE_URL = "https://www.okx.com";
var INSTRUMENT_CACHE_TTL_MS3 = 10 * 6e4;
var ID_RE = /^([A-Z]+)-USD(?:_UM)?-(\d{2})(\d{2})(\d{2})-([\d.]+)-([CP])$/;
var OKX_FAMILIES = {
  BTC: { family: "BTC-USD", prefix: "BTC", index: "BTC-USD", usd: false },
  ETH: { family: "ETH-USD", prefix: "ETH", index: "ETH-USD", usd: false },
  SOL: { family: "SOL-USD_UM", prefix: "SOL", index: "SOL-USD", usd: true },
  HYPE: { family: "HYPE-USD_UM", prefix: "HYPE", index: "HYPE-USD", usd: true },
  // Options on OKX's XAU (spot gold) index, not on the XAUT token the row is named for.
  XAUT: { family: "XAU-USD_UM", prefix: "XAU", index: "XAU-USD", usd: true, flags: ["wrapper_basis"] }
};
var num6 = (v) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
var pos3 = (v) => {
  const n = num6(v);
  return n != null && n > 0 ? n : null;
};
function parseOkxId(instId, underlying, prefix = underlying) {
  const m = ID_RE.exec(instId);
  if (!m || m[1] !== prefix) return null;
  const expiryTs = Date.UTC(2e3 + Number(m[2]), Number(m[3]) - 1, Number(m[4]), 8);
  const strike = Number(m[5]);
  if (!Number.isFinite(strike)) return null;
  return {
    venue: "okx",
    instrumentId: instId,
    underlying,
    expiryTs,
    expiryDate: `20${m[2]}${m[3]}${m[4]}`,
    strike,
    kind: m[6] === "C" ? "call" : "put"
  };
}
function mapOkxChain(raw, underlying, now, fam = { prefix: underlying, usd: false }) {
  const index = pos3(raw.index.data?.[0]?.idxPx);
  if (index == null) return { instruments: [], quotes: [] };
  const fx = fam.usd ? 1 : index;
  const tick = new Map((raw.tickers.data ?? []).map((t) => [t.instId, t]));
  const summ = new Map((raw.optSummary.data ?? []).map((s) => [s.instId, s]));
  const mark = new Map((raw.markPrice.data ?? []).map((m) => [m.instId, m]));
  const instruments = [];
  const quotes = [];
  for (const r of raw.instruments.data ?? []) {
    const inst = r.instId && r.state === "live" ? parseOkxId(r.instId, underlying, fam.prefix) : null;
    const coinPerContract = (num6(r.ctVal) ?? 0) * (num6(r.ctMult) ?? 0);
    if (!inst || !(coinPerContract > 0)) continue;
    const t = tick.get(r.instId);
    const s = summ.get(r.instId);
    const bid = pos3(t?.bidPx);
    const ask = pos3(t?.askPx);
    const markPx = pos3(mark.get(r.instId)?.markPx);
    instruments.push(inst);
    quotes.push({
      venue: "okx",
      instrumentId: inst.instrumentId,
      ts: num6(t?.ts) ?? now,
      bid: bid != null ? bid * fx : null,
      bidSize: bid != null ? (num6(t?.bidSz) ?? 0) * coinPerContract : null,
      ask: ask != null ? ask * fx : null,
      askSize: ask != null ? (num6(t?.askSz) ?? 0) * coinPerContract : null,
      mark: markPx != null ? markPx * fx : null,
      indexPrice: index,
      forward: pos3(s?.fwdPx),
      iv: pos3(s?.markVol),
      ivSource: "market",
      greeks: { delta: num6(s?.delta), gamma: num6(s?.gamma), vega: num6(s?.vega), theta: num6(s?.theta), rho: null },
      source: "okx:rest",
      ...fam.flags?.length ? { flags: [...fam.flags] } : {}
    });
  }
  return { instruments, quotes };
}
var OkxAdapter = class {
  constructor(baseUrl = OKX_BASE_URL) {
    this.baseUrl = baseUrl;
  }
  baseUrl;
  venue = "okx";
  health = new HealthTracker("okx", "okx:rest", 9e4);
  // Half the documented per-IP limits: opt-summary 2 / 2 s (its own limiter), the rest ≥ 10 / 2 s.
  limiter = new RateLimiter(100, 2e3, 5);
  summaryLimiter = new RateLimiter(1e3, 2e3, 1);
  instrumentCache = /* @__PURE__ */ new Map();
  getHealth() {
    return this.health.snapshot();
  }
  async get(path, limiter = this.limiter) {
    await limiter.acquire();
    const res = await fetchWithTimeout(`${this.baseUrl}${path}`, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`OKX ${path}: HTTP ${res.status}`);
    const env = await res.json();
    if (env.code !== "0" || !Array.isArray(env.data)) throw new Error(`OKX ${path}: code ${env.code} ${env.msg ?? ""}`);
    return env;
  }
  async instruments(family) {
    const cached = this.instrumentCache.get(family);
    if (cached && Date.now() - cached.ts < INSTRUMENT_CACHE_TTL_MS3) return cached.data;
    const data = await this.get(`/api/v5/public/instruments?instType=OPTION&instFamily=${family}`);
    this.instrumentCache.set(family, { ts: Date.now(), data });
    return data;
  }
  async getChain(underlying) {
    const fam = OKX_FAMILIES[underlying];
    if (!fam) return { instruments: [], quotes: [] };
    const family = fam.family;
    try {
      const [instruments, tickers, optSummary, markPrice, index] = await Promise.all([
        this.instruments(family),
        this.get(`/api/v5/market/tickers?instType=OPTION&instFamily=${family}`),
        this.get(`/api/v5/public/opt-summary?instFamily=${family}`, this.summaryLimiter),
        this.get(`/api/v5/public/mark-price?instType=OPTION&instFamily=${family}`),
        this.get(`/api/v5/market/index-tickers?instId=${fam.index}`)
      ]);
      const chain = mapOkxChain({ instruments, tickers, optSummary, markPrice, index }, underlying, Date.now(), fam);
      this.health.ok();
      return chain;
    } catch (err) {
      this.health.fail(err);
      throw err;
    }
  }
  /** Public block-trade tape (rfqPrints.ts, row 126): no counterparties in it. */
  async rfqPublicTrades(limit = 100) {
    return this.get(`/api/v5/rfq/public-trades?limit=${limit}`);
  }
  /** Coin per contract from the cached listing (ctVal × ctMult); null when the family is not cached. */
  coinPerContract(instId) {
    const family = instId.split("-").slice(0, 2).join("-");
    const r = this.instrumentCache.get(family)?.data.data?.find((i) => i.instId === instId);
    const v = (num6(r?.ctVal) ?? 0) * (num6(r?.ctMult) ?? 0);
    return v > 0 ? v : null;
  }
  async getInstruments(underlying) {
    return (await this.getChain(underlying)).instruments;
  }
  async getTicker(instrumentId) {
    const prefix = ID_RE.exec(instrumentId)?.[1];
    const underlying = Object.entries(OKX_FAMILIES).find(([, f]) => f.prefix === prefix)?.[0];
    if (!underlying) return null;
    return (await this.getChain(underlying)).quotes.find((q) => q.instrumentId === instrumentId) ?? null;
  }
  async getIVSurface(underlying) {
    const { instruments, quotes } = await this.getChain(underlying);
    const byId = new Map(quotes.map((q) => [q.instrumentId, q]));
    return instruments.flatMap((i) => {
      const q = byId.get(i.instrumentId);
      return q?.iv != null ? [{ venue: "okx", underlying, expiryTs: i.expiryTs, strike: i.strike, iv: q.iv, forward: q.forward ?? null, source: "okx:rest" }] : [];
    });
  }
};

// src/adapters/gate.ts
var GATE_BASE_URL = "https://api.gateio.ws/api/v4";
var CONTRACT_CACHE_TTL_MS = 10 * 6e4;
var LISTING_TTL_MS2 = 30 * 6e4;
var GATE_FETCH_TIMEOUT_MS = 11e3;
var GATE_SYMBOLS = { WTI: { symbol: "CL", flags: ["wrapper_basis"] } };
var gateSymbol = (underlying) => GATE_SYMBOLS[underlying]?.symbol ?? underlying;
var NAME_RE4 = /^([A-Z0-9]+)_USDT-(\d{4})(\d{2})(\d{2})-([\d.]+)-([CP])$/;
var num7 = (v) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
var pos4 = (v) => {
  const n = num7(v);
  return n != null && n > 0 ? n : null;
};
function parseGateName(name, underlying) {
  const m = NAME_RE4.exec(name);
  if (!m || m[1] !== gateSymbol(underlying)) return null;
  const expiryTs = Date.UTC(Number(m[2]), Number(m[3]) - 1, Number(m[4]), 8);
  const strike = Number(m[5]);
  if (!Number.isFinite(strike)) return null;
  return { venue: "gate", instrumentId: name, underlying, expiryTs, expiryDate: `${m[2]}${m[3]}${m[4]}`, strike, kind: m[6] === "C" ? "call" : "put" };
}
function mapGateChain(contracts, tickers, underlying, now) {
  const tick = new Map(tickers.map((t) => [t.name, t]));
  const flags = GATE_SYMBOLS[underlying]?.flags;
  const instruments = [];
  const quotes = [];
  for (const c of contracts) {
    const inst = c.name && c.is_active !== false ? parseGateName(c.name, underlying) : null;
    const coinPerContract = num7(c.multiplier);
    const t = tick.get(c.name);
    if (!inst || !(coinPerContract && coinPerContract > 0) || !t) continue;
    const bid = pos4(t.bid1_price);
    const ask = pos4(t.ask1_price);
    instruments.push(inst);
    quotes.push({
      venue: "gate",
      instrumentId: inst.instrumentId,
      ts: now,
      bid,
      bidSize: bid != null ? (num7(t.bid1_size) ?? 0) * coinPerContract : null,
      ask,
      askSize: ask != null ? (num7(t.ask1_size) ?? 0) * coinPerContract : null,
      mark: pos4(t.mark_price),
      indexPrice: pos4(t.index_price),
      forward: pos4(t.underlying_price),
      iv: pos4(t.mark_iv),
      ivSource: "market",
      greeks: { delta: num7(t.delta), gamma: num7(t.gamma), vega: num7(t.vega), theta: num7(t.theta), rho: null },
      source: "gate:rest",
      ...flags?.length ? { flags: [...flags] } : {}
    });
  }
  return { instruments, quotes };
}
var GateAdapter = class {
  constructor(baseUrl = GATE_BASE_URL) {
    this.baseUrl = baseUrl;
  }
  baseUrl;
  venue = "gate";
  health = new HealthTracker("gate", "gate:rest", 9e4);
  // A tenth of the documented 200 req / 10 s per endpoint.
  limiter = new RateLimiter(100, 1e4, 20);
  contractCache = /* @__PURE__ */ new Map();
  /** Option underlyings from `/options/underlyings` (`name` BTC_USDT …), as Gate symbols. */
  listed = new ListedUnderlyings(async () => {
    const list2 = await this.get("/options/underlyings");
    if (!Array.isArray(list2)) throw new Error("Gate underlyings: unexpected response");
    const names = list2.flatMap((u) => typeof u?.name === "string" && u.name.endsWith("_USDT") ? [u.name.slice(0, -5)] : []);
    if (names.length === 0) throw new Error("Gate underlyings: none listed");
    return names;
  }, LISTING_TTL_MS2);
  getHealth() {
    return this.health.snapshot();
  }
  async get(path) {
    await this.limiter.acquire();
    const res = await fetchWithTimeout(`${this.baseUrl}${path}`, { headers: { Accept: "application/json" } }, GATE_FETCH_TIMEOUT_MS);
    if (res.status === 400) {
      const body = await res.json().catch(() => null);
      if (body?.label === "CONTRACT_NOT_FOUND") return [];
      throw new Error(`Gate ${path}: HTTP 400 ${body?.label ?? ""}`);
    }
    if (!res.ok) throw new Error(`Gate ${path}: HTTP ${res.status}`);
    return await res.json();
  }
  async contracts(underlying) {
    const cached = this.contractCache.get(underlying);
    if (cached && Date.now() - cached.ts < CONTRACT_CACHE_TTL_MS) return cached.list;
    const list2 = await this.get(`/options/contracts?underlying=${gateSymbol(underlying)}_USDT`);
    this.contractCache.set(underlying, { ts: Date.now(), list: Array.isArray(list2) ? list2 : [] });
    return Array.isArray(list2) ? list2 : [];
  }
  async getChain(underlying) {
    try {
      if (await this.listed.has(gateSymbol(underlying)) === false) {
        this.health.ok();
        return { instruments: [], quotes: [] };
      }
      const contracts = await this.contracts(underlying);
      if (contracts.length === 0) {
        this.health.ok();
        return { instruments: [], quotes: [] };
      }
      const tickers = await this.get(`/options/tickers?underlying=${gateSymbol(underlying)}_USDT`);
      const chain = mapGateChain(contracts, Array.isArray(tickers) ? tickers : [], underlying, Date.now());
      this.health.ok();
      return chain;
    } catch (err) {
      this.health.fail(err);
      throw err;
    }
  }
  async getInstruments(underlying) {
    return (await this.getChain(underlying)).instruments;
  }
  async getTicker(instrumentId) {
    const underlying = NAME_RE4.exec(instrumentId)?.[1];
    if (!underlying) return null;
    return (await this.getChain(underlying)).quotes.find((q) => q.instrumentId === instrumentId) ?? null;
  }
  async getIVSurface(underlying) {
    const { instruments, quotes } = await this.getChain(underlying);
    const byId = new Map(quotes.map((q) => [q.instrumentId, q]));
    return instruments.flatMap((i) => {
      const q = byId.get(i.instrumentId);
      return q?.iv != null ? [{ venue: "gate", underlying, expiryTs: i.expiryTs, strike: i.strike, iv: q.iv, forward: q.forward ?? null, source: "gate:rest" }] : [];
    });
  }
};

// src/adapters/paradex.ts
var PARADEX_BASE_URL = "https://api.prod.paradex.trade/v1";
var b = (base, flags) => ({ base, ...flags ? { flags } : {} });
var PARADEX_BASES = {
  BTC: b("BTC"),
  ETH: b("ETH"),
  SOL: b("SOL"),
  HYPE: b("HYPE"),
  ZEC: b("ZEC"),
  NEAR: b("NEAR"),
  META: b("META"),
  NVDA: b("NVDA"),
  SPCX: b("SPCX"),
  MU: b("MU"),
  MSTR: b("MSTR"),
  TSLA: b("TSLA"),
  LLY: b("LLY"),
  ANT: b("ANT"),
  // Listed by 2026-12-16 (row 112). AAPL AMZN MSFT AMD SNDK pair with Hypercall; NET NKE BB STRK are Paradex-only.
  AAPL: b("AAPL"),
  AMZN: b("AMZN"),
  MSFT: b("MSFT"),
  AMD: b("AMD"),
  SNDK: b("SNDK"),
  NET: b("NET"),
  NKE: b("NKE"),
  BB: b("BB"),
  STRK: b("STRK"),
  // PLTR and DELL pair with Hypercall (row 117).
  PLTR: b("PLTR"),
  DELL: b("DELL"),
  US500: b("US500"),
  US100: b("US100"),
  WTI: b("CL", ["wrapper_basis"]),
  XAUT: b("XAU", ["wrapper_basis"])
};
var MARKETS_CACHE_TTL_MS = 10 * 6e4;
var SUMMARY_TTL_MS = 5e3;
var SUMMARY_FETCH_TIMEOUT_MS = 25e3;
var NAME_RE5 = /^([A-Z0-9]+)-USD-(\d{1,2})([A-Z]{3})(\d{2})-([\d._]+)-([CP])$/;
var MONTHS2 = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
var num8 = (v) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
var pos5 = (v) => {
  const n = num8(v);
  return n != null && n > 0 ? n : null;
};
function parseParadexMarket(m, underlying) {
  const spec = PARADEX_BASES[underlying];
  const n = m.symbol ? NAME_RE5.exec(m.symbol) : null;
  if (!spec || !n || n[1] !== spec.base || m.asset_kind !== "OPTION" || m.base_currency !== spec.base) return null;
  if (num8(m.funding_period_hours) !== 0 || m.trading_mode === "RFQ_ONLY") return null;
  const expiryTs = num8(m.expiry_at);
  const strike = num8(m.strike_price);
  const month = MONTHS2.indexOf(n[3]);
  if (expiryTs == null || strike == null || month < 0) return null;
  const d = new Date(expiryTs);
  if (d.getUTCFullYear() !== 2e3 + Number(n[4]) || d.getUTCMonth() !== month || d.getUTCDate() !== Number(n[2])) return null;
  return {
    venue: "paradex",
    instrumentId: m.symbol,
    underlying,
    expiryTs,
    expiryDate: new Date(expiryTs).toISOString().slice(0, 10).replace(/-/g, ""),
    strike,
    kind: m.option_type === "CALL" ? "call" : "put"
  };
}
var summaryIndex = /* @__PURE__ */ new WeakMap();
var parsedMarkets = /* @__PURE__ */ new WeakMap();
function instrumentsFor(markets, underlying) {
  let byUnderlying = parsedMarkets.get(markets);
  if (!byUnderlying) parsedMarkets.set(markets, byUnderlying = /* @__PURE__ */ new Map());
  let list2 = byUnderlying.get(underlying);
  if (!list2) {
    list2 = [];
    for (const m of markets) {
      const inst = parseParadexMarket(m, underlying);
      if (inst) list2.push(inst);
    }
    byUnderlying.set(underlying, list2);
  }
  return list2;
}
function mapParadexChain(markets, summary, underlying, now) {
  let bySymbol = summaryIndex.get(summary);
  if (!bySymbol) summaryIndex.set(summary, bySymbol = new Map(summary.map((s) => [s.symbol, s])));
  const flags = PARADEX_BASES[underlying]?.flags;
  const instruments = [];
  const quotes = [];
  for (const parsed of instrumentsFor(markets, underlying)) {
    const s = bySymbol.get(parsed.instrumentId);
    if (!s) continue;
    const inst = { ...parsed };
    const bid = pos5(s.bid);
    const ask = pos5(s.ask);
    instruments.push(inst);
    quotes.push({
      venue: "paradex",
      instrumentId: inst.instrumentId,
      ts: num8(s.created_at) ?? now,
      bid,
      bidSize: bid != null ? num8(s.bid_size) ?? 0 : null,
      ask,
      askSize: ask != null ? num8(s.ask_size) ?? 0 : null,
      mark: pos5(s.mark_price),
      indexPrice: pos5(s.underlying_price),
      iv: pos5(s.mark_iv),
      ivSource: "market",
      greeks: { delta: num8(s.delta), gamma: num8(s.greeks?.gamma), vega: num8(s.greeks?.vega), theta: num8(s.greeks?.theta), rho: num8(s.greeks?.rho) },
      source: "paradex:rest",
      ...flags?.length ? { flags: [...flags] } : {}
    });
  }
  return { instruments, quotes };
}
var ParadexAdapter = class {
  constructor(baseUrl = PARADEX_BASE_URL) {
    this.baseUrl = baseUrl;
  }
  baseUrl;
  venue = "paradex";
  health = new HealthTracker("paradex", "paradex:rest", 9e4);
  // Far under the documented 1500 req / min per IP.
  limiter = new RateLimiter(200, 1e4, 10);
  markets = null;
  marketsRead = null;
  summary = null;
  getHealth() {
    return this.health.snapshot();
  }
  async get(path, timeoutMs) {
    await this.limiter.acquire();
    const res = await fetchWithTimeout(`${this.baseUrl}${path}`, { headers: { Accept: "application/json" } }, timeoutMs);
    if (!res.ok) throw new Error(`Paradex ${path}: HTTP ${res.status}`);
    return await res.json();
  }
  /**
   * One shared read: every underlying asked at once when the cache expired (~22 reads queued behind
   * the 10-per-10 s limiter, past the chain deadline). An expired list keeps serving while it refreshes.
   */
  async marketList() {
    if (this.markets && Date.now() - this.markets.ts < MARKETS_CACHE_TTL_MS) return this.markets.list;
    if (!this.marketsRead) {
      this.marketsRead = this.get("/markets").then(({ results }) => {
        this.markets = { ts: Date.now(), list: results ?? [] };
        return this.markets.list;
      }).finally(() => {
        this.marketsRead = null;
      });
    }
    if (this.markets) {
      this.marketsRead.catch(() => void 0);
      return this.markets.list;
    }
    return this.marketsRead;
  }
  summaryAll() {
    if (this.summary && Date.now() - this.summary.ts < SUMMARY_TTL_MS) return this.summary.read;
    const read = this.get("/markets/summary?market=ALL", SUMMARY_FETCH_TIMEOUT_MS).then((r) => r.results ?? []);
    this.summary = { ts: Date.now(), read };
    read.catch(() => this.summary = null);
    return read;
  }
  async getChain(underlying) {
    if (!PARADEX_BASES[underlying]) return { instruments: [], quotes: [] };
    try {
      const [markets, summary] = await Promise.all([this.marketList(), this.summaryAll()]);
      const chain = mapParadexChain(markets, summary, underlying, Date.now());
      this.health.ok();
      return chain;
    } catch (err) {
      this.health.fail(err);
      throw err;
    }
  }
  async getInstruments(underlying) {
    return (await this.getChain(underlying)).instruments;
  }
  async getTicker(instrumentId) {
    const base = NAME_RE5.exec(instrumentId)?.[1];
    const underlying = Object.entries(PARADEX_BASES).find(([, b2]) => b2.base === base)?.[0];
    if (!underlying) return null;
    return (await this.getChain(underlying)).quotes.find((q) => q.instrumentId === instrumentId) ?? null;
  }
  async getIVSurface(underlying) {
    const { instruments, quotes } = await this.getChain(underlying);
    const byId = new Map(quotes.map((q) => [q.instrumentId, q]));
    return instruments.flatMap((i) => {
      const q = byId.get(i.instrumentId);
      return q?.iv != null ? [{ venue: "paradex", underlying, expiryTs: i.expiryTs, strike: i.strike, iv: q.iv, forward: null, source: "paradex:rest" }] : [];
    });
  }
};

// src/adapters/aevo.ts
var AEVO_BASE_URL = "https://api.aevo.xyz";
var AEVO_ASSETS = ["BTC", "ETH", "SOL", "HYPE"];
var MARKETS_TTL_MS = 10 * 6e4;
var MONTHS3 = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
var NAME_RE6 = /^([A-Z0-9]+)-(\d{1,2})([A-Z]{3})(\d{2})-([\d.]+)-([CP])$/;
var num9 = (v) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
var pos6 = (v) => {
  const n = num9(v);
  return n != null && n > 0 ? n : null;
};
function parseAevoName(name, underlying) {
  const m = NAME_RE6.exec(name);
  if (!m || m[1] !== underlying) return null;
  const month = MONTHS3.indexOf(m[3]);
  const strike = Number(m[5]);
  if (month < 0 || !Number.isFinite(strike)) return null;
  const year = 2e3 + Number(m[4]);
  const day = Number(m[2]);
  return {
    venue: "aevo",
    instrumentId: name,
    underlying,
    expiryTs: Date.UTC(year, month, day, 8),
    expiryDate: `${year}${String(month + 1).padStart(2, "0")}${String(day).padStart(2, "0")}`,
    strike,
    kind: m[6] === "C" ? "call" : "put"
  };
}
function mapAevoChain(chain, underlying, index, now) {
  const instruments = [];
  const quotes = [];
  for (const o of [...chain.options?.calls ?? [], ...chain.options?.puts ?? []]) {
    const inst = o.instrument_name ? parseAevoName(o.instrument_name, underlying) : null;
    if (!inst) continue;
    const expNs = num9(o.expiry);
    if (expNs != null && Math.round(expNs / 1e6) !== inst.expiryTs) continue;
    const bid = pos6(o.ticker?.bid?.price);
    const ask = pos6(o.ticker?.ask?.price);
    instruments.push(inst);
    quotes.push({
      venue: "aevo",
      instrumentId: inst.instrumentId,
      ts: now,
      bid,
      bidSize: bid != null ? num9(o.ticker?.bid?.volume) ?? 0 : null,
      ask,
      askSize: ask != null ? num9(o.ticker?.ask?.volume) ?? 0 : null,
      mark: pos6(o.mark_price),
      indexPrice: index,
      iv: pos6(o.iv),
      ivSource: "market",
      greeks: { delta: num9(o.delta), gamma: null, vega: null, theta: null, rho: null },
      source: "aevo:rest"
    });
  }
  return { instruments, quotes };
}
var AEVO_FAST_PACE = { minIntervalMs: 200, windowMs: 2e3, maxPerWindow: 10 };
var AEVO_SAFE_PACE = { minIntervalMs: 250, windowMs: 2e3, maxPerWindow: 5 };
var AEVO_NEAR_MS = 7 * 864e5;
function aevoExpiriesToRead(expiries, lastRead, now) {
  const near = [];
  const far = [];
  for (const e of expiries) (Number(e) / 1e6 - now <= AEVO_NEAR_MS || lastRead(e) == null ? near : far).push(e);
  const stalest = [...far].sort((a, b2) => lastRead(a) - lastRead(b2)).slice(0, Math.ceil(far.length / 2));
  return expiries.filter((e) => near.includes(e) || stalest.includes(e));
}
var AevoAdapter = class {
  constructor(baseUrl = AEVO_BASE_URL) {
    this.baseUrl = baseUrl;
  }
  baseUrl;
  venue = "aevo";
  health = new HealthTracker("aevo", "aevo:rest", 9e4);
  // No published number: 429 + X-RETRY-AFTER (ns) is the documented signal (row 115).
  limiter = new BackoffLimiter(AEVO_FAST_PACE, AEVO_SAFE_PACE, 10 * 6e4);
  markets = /* @__PURE__ */ new Map();
  /** Last options-chain read per `asset|expiry` (ns), with its read time. */
  chains = /* @__PURE__ */ new Map();
  getHealth() {
    return this.health.snapshot();
  }
  async get(path) {
    await this.limiter.acquire();
    const res = await fetchWithTimeout(`${this.baseUrl}${path}`, { headers: { Accept: "application/json" } });
    if (res.status === 429) this.limiter.throttled(Number(res.headers.get("x-retry-after")) / 1e6);
    if (!res.ok) throw new Error(`Aevo ${path}: HTTP ${res.status}`);
    return await res.json();
  }
  /** Active expiries (ns strings), from /markets, cached 10 min. */
  async expiries(asset) {
    const cached = this.markets.get(asset);
    if (cached && Date.now() - cached.ts < MARKETS_TTL_MS) return cached.expiries;
    const list2 = await this.get(`/markets?asset=${asset}&instrument_type=OPTION`);
    if (!Array.isArray(list2)) throw new Error(`Aevo /markets ${asset}: not an array`);
    const expiries = [...new Set(list2.filter((m) => m.is_active !== false && m.underlying_asset === asset && m.expiry).map((m) => m.expiry))].sort();
    this.markets.set(asset, { ts: Date.now(), expiries });
    return expiries;
  }
  async getChain(underlying) {
    if (!AEVO_ASSETS.includes(underlying)) return { instruments: [], quotes: [] };
    try {
      const now = Date.now();
      const expiries = (await this.expiries(underlying)).filter((e) => Number(e) / 1e6 > now);
      const toRead = aevoExpiriesToRead(expiries, (e) => this.chains.get(`${underlying}|${e}`)?.ts, now);
      const [indexRes, ...chains] = await Promise.all([
        this.get(`/index?asset=${underlying}`),
        ...toRead.map((expiry) => this.get(`/options-chain?asset=${underlying}&expiry=${expiry}`))
      ]);
      const readTs = Date.now();
      toRead.forEach((e, k) => this.chains.set(`${underlying}|${e}`, { ts: readTs, chain: chains[k] }));
      for (const key of this.chains.keys()) if (key.startsWith(`${underlying}|`) && !expiries.includes(key.slice(underlying.length + 1))) this.chains.delete(key);
      const index = pos6(indexRes.price);
      const instruments = [];
      const quotes = [];
      for (const e of expiries) {
        const cached = this.chains.get(`${underlying}|${e}`);
        if (!cached) continue;
        const mapped = mapAevoChain(cached.chain, underlying, index, cached.ts);
        instruments.push(...mapped.instruments);
        quotes.push(...mapped.quotes);
      }
      this.health.ok();
      return { instruments, quotes };
    } catch (err) {
      this.health.fail(err);
      throw err;
    }
  }
  async getInstruments(underlying) {
    return (await this.getChain(underlying)).instruments;
  }
  async getTicker(instrumentId) {
    const underlying = NAME_RE6.exec(instrumentId)?.[1];
    if (!underlying) return null;
    return (await this.getChain(underlying)).quotes.find((q) => q.instrumentId === instrumentId) ?? null;
  }
  async getIVSurface(underlying) {
    const { instruments, quotes } = await this.getChain(underlying);
    const byId = new Map(quotes.map((q) => [q.instrumentId, q]));
    return instruments.flatMap((i) => {
      const q = byId.get(i.instrumentId);
      return q?.iv != null ? [{ venue: "aevo", underlying, expiryTs: i.expiryTs, strike: i.strike, iv: q.iv, forward: null, source: "aevo:rest" }] : [];
    });
  }
};

// src/adapters/olive/marketFile.ts
var OLIVE_MARKET_FILE_BASE = "https://olive.exchange/public/market";
function parseOliveMarketFile(json, underlying, curveShape = "linear") {
  const u = underlying.toUpperCase();
  if (!json || typeof json !== "object") return null;
  const num11 = (v) => {
    const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
    return Number.isFinite(n) ? n : null;
  };
  const snap = json.state?.payload?.snapshot;
  const ticker = (json.ticker ?? []).find((t) => t?.symbol === `${u}/USD`);
  const oracle = snap?.executionOracle?.base;
  const oracleSpot = oracle?.label === `${u}/USD` && oracle?.isFresh === true ? num11(oracle.price) : null;
  const spot = num11(ticker?.price) ?? oracleSpot;
  const volObj = snap?.volatility;
  const vol = num11(volObj?.volatility);
  const volOnChainMs = num11(volObj?.timestamp) != null ? num11(volObj.timestamp) * 1e3 : null;
  const summary = snap?.poolSummary ?? {};
  const aumUsd = num11(summary?.aumUsd) ?? (num11(snap?.poolAccount?.aumUsd) != null ? num11(snap.poolAccount.aumUsd) / 1e6 : null);
  const entryClaimsUsd = num11(summary?.openPositionEntryClaimsUsd) ?? (num11(snap?.poolAccount?.openPositionEntryClaimsUsd) != null ? num11(snap.poolAccount.openPositionEntryClaimsUsd) / 1e6 : null);
  const ownedNative = (o) => {
    const owned = num11(o.tokenOwned);
    return owned == null ? null : owned - (num11(o.pendingEscrowNative) ?? 0);
  };
  const custodyBal = (c) => {
    if (!c || typeof c !== "object") return { free: null, owned: null };
    const o = c;
    const owned = ownedNative(o);
    const locked = num11(o.tokenLocked) ?? 0;
    const decimals = num11(o.decimals);
    if (owned == null || decimals == null || decimals < 0 || decimals > 18) return { free: null, owned: null };
    const scale = Math.pow(10, decimals);
    return { free: Math.max(0, (owned - locked) / scale), owned: owned / scale };
  };
  const raw = snap?.rawOnChainPoolSnapshot;
  const fixedSide = (c, i) => {
    const st = raw?.poolAccount?.fixedRateStates?.[i];
    const beta = num11(raw?.poolAccount?.fixedRateBetaBps);
    const decimals = c && typeof c === "object" ? num11(c.decimals) : null;
    const exposure = num11(st?.liveExposureNative), timeValue = num11(st?.timeValueNative);
    if (beta == null || decimals == null || exposure == null || timeValue == null) return null;
    const scale = Math.pow(10, decimals);
    return { betaBps: beta, exposure: exposure / scale, timeValue: timeValue / scale };
  };
  const fixedRate = { token: fixedSide(raw?.underlyingCustody, 0), usdc: fixedSide(raw?.usdcCustody, 1) };
  const underlyingBal = custodyBal(raw?.underlyingCustody);
  const usdcBal = custodyBal(raw?.usdcCustody);
  const underlyingFree = underlyingBal.free;
  const usdcFreeUsd = usdcBal.free;
  const underlyingOwned = underlyingBal.owned;
  const usdcOwnedUsd = usdcBal.owned;
  const curveNodes = (custody) => {
    const pts = Array.isArray(custody?.borrowRateCurve?.points) ? custody.borrowRateCurve.points : [];
    const byUtil = /* @__PURE__ */ new Map();
    for (const p of pts) {
      const x = num11(p?.utilizationRateBps);
      const y = num11(p?.borrowRateBps);
      if (x != null && y != null) byUtil.set(x, y);
    }
    const uniq = [...byUtil.entries()].sort((a, b2) => a[0] - b2[0]);
    return uniq.length > 0 ? uniq.map(([utilizationBps, rateBps]) => ({ utilizationBps, rateBps })) : null;
  };
  const curveRate = (custody, nodes) => {
    if (nodes == null || nodes.length === 0) return null;
    const owned = custody && typeof custody === "object" ? ownedNative(custody) : null;
    const locked = num11(custody?.tokenLocked) ?? 0;
    if (owned == null || owned <= 0) return null;
    const rate = curveRateBpsAt(nodes, Math.floor(locked / owned * 1e4 + 1e-9), curveShape);
    return rate == null ? null : Math.floor(rate + 1e-9);
  };
  const tokenCurve = raw?.underlyingCustody ? curveNodes(raw.underlyingCustody) : null;
  const usdcCurve = raw?.usdcCustody ? curveNodes(raw.usdcCustody) : null;
  const tokenRateBps = raw?.underlyingCustody ? curveRate(raw.underlyingCustody, tokenCurve) : null;
  const usdcRateBps = raw?.usdcCustody ? curveRate(raw.usdcCustody, usdcCurve) : null;
  const rates = tokenRateBps != null && usdcRateBps != null ? { tokenApr: tokenRateBps / 1e4, usdcApr: usdcRateBps / 1e4 } : null;
  const liquidityUsd = underlyingFree != null && usdcFreeUsd != null && spot != null ? underlyingFree * spot + usdcFreeUsd : aumUsd != null && entryClaimsUsd != null ? Math.max(0, aumUsd - entryClaimsUsd) : aumUsd;
  const asOfMs = num11(json.asOf ? Date.parse(json.asOf) : NaN);
  if (spot == null && vol == null) return null;
  return {
    venue: "olive",
    underlying: u,
    spot,
    vol,
    liquidityUsd,
    aumUsd,
    entryClaimsUsd,
    underlyingFree,
    usdcFreeUsd,
    underlyingOwned,
    usdcOwnedUsd,
    rates,
    curves: { token: tokenCurve, usdc: usdcCurve },
    fixedRate,
    curveShape,
    asOfMs,
    volOnChainMs,
    projectionBranch: volObj?.projectionBranch ?? null,
    poolAddress: typeof raw?.poolAddress === "string" ? raw.poolAddress : typeof summary?.address === "string" ? summary.address : null
  };
}
var MARKET_FILE_MAX_AGE_MS = 12e4;
function isMarketFileFresh(data, now, maxAgeMs = MARKET_FILE_MAX_AGE_MS) {
  return data.asOfMs != null && now - data.asOfMs <= maxAgeMs;
}
async function fetchOliveMarketFile(base, underlying, timeoutMs = 8e3, curveShape = "linear") {
  try {
    const res = await fetchWithTimeout(
      `${base}/${underlying.toUpperCase()}%2FUSDC.json`,
      { headers: { Accept: "application/json" } },
      timeoutMs
    );
    if (!res.ok) return null;
    return parseOliveMarketFile(await res.json(), underlying, curveShape);
  } catch {
    return null;
  }
}

// src/olivePools.ts
var OLIVE_MARKETS_URL = "https://olive.exchange/public/markets.json";
var OLIVE_HEDGES = {
  BTC: { underlying: "BTC", venues: ["derive", "coincall", "deribit", "okx", "gate", "paradex", "callput", "aevo"] },
  ETH: { underlying: "ETH", venues: ["derive", "coincall", "deribit", "okx", "gate", "paradex", "callput", "aevo"] },
  SOL: { underlying: "SOL", venues: ["derive", "coincall", "deribit", "gate", "paradex", "okx", "aevo"] },
  ZEC: { underlying: "ZEC", venues: ["derive", "paradex"] },
  XRP: { underlying: "XRP", venues: ["derive", "coincall", "deribit", "gate"] },
  BNB: { underlying: "BNB", venues: ["coincall", "gate"] },
  DOGE: { underlying: "DOGE", venues: ["coincall", "gate"] },
  HYPE: { underlying: "HYPE", venues: ["derive", "coincall", "deribit", "gate", "paradex", "okx", "aevo"] },
  TRX: { underlying: "TRX", venues: ["deribit"] },
  AVAX: { underlying: "AVAX", venues: ["deribit"] },
  LTC: { underlying: "LTC", venues: ["gate"] },
  ADA: { underlying: "ADA", venues: ["gate", "derive"] },
  AAVE: { underlying: "AAVE", venues: ["coincall"] },
  TRUMP: { underlying: "TRUMP", venues: ["coincall"] },
  PAXG: { underlying: "XAUT", venues: ["coincall", "gate", "derive", "okx", "paradex"] },
  SPYX: { underlying: "SPY", venues: ["coincall", "callput"] },
  QQQX: { underlying: "QQQ", venues: ["coincall", "callput"] },
  TSLAX: { underlying: "TSLA", venues: ["callput"] },
  NVDAX: { underlying: "NVDA", venues: ["hypercall", "callput", "derive", "paradex"] },
  METAX: { underlying: "META", venues: ["callput", "paradex"] },
  GOOGLX: { underlying: "GOOGL", venues: ["callput"] },
  AAPLX: { underlying: "AAPL", venues: ["callput"] },
  AMZNX: { underlying: "AMZN", venues: ["callput"] },
  MSFTX: { underlying: "MSFT", venues: ["callput"] },
  COINX: { underlying: "COIN", venues: ["callput"] },
  HOODX: { underlying: "HOOD", venues: ["callput"] },
  CRCLX: { underlying: "CRCL", venues: ["callput"] },
  MUX: { underlying: "MU", venues: ["callput", "paradex"] },
  SKHY: { underlying: "SKHY", venues: ["callput"] },
  SPCXX: { underlying: "SPCX", venues: ["callput", "paradex"] },
  // Derive option listings read 2026-11-22 (row 93); ANT also on Hypercall's /markets (row 80).
  VVV: { underlying: "VVV", venues: ["derive"] },
  PUMP: { underlying: "PUMP", venues: ["derive"] },
  ANTX: { underlying: "ANT", venues: ["derive", "hypercall"] },
  // Paradex TradFi options read 2026-11-22 (row 96).
  MSTRX: { underlying: "MSTR", venues: ["paradex"] },
  // Coincall lists WLFI options (row 97).
  WLFI: { underlying: "WLFI", venues: ["coincall"] }
};
var readFailed = (file) => file == null;
function snapshotPool(symbol, file, now) {
  const hedge = OLIVE_HEDGES[symbol];
  const spot = file?.spot ?? null;
  return {
    symbol,
    hedgeUnderlying: hedge?.underlying ?? null,
    hedgeVenues: hedge?.venues ?? [],
    spot,
    callCapacityUsd: file?.underlyingFree != null && spot != null ? file.underlyingFree * spot : null,
    putCapacityUsd: file?.usdcFreeUsd ?? null,
    ts: now
  };
}
var capacity = (s) => Math.max(s.callCapacityUsd ?? 0, s.putCapacityUsd ?? 0);
function poolAlerts(prev, next, opts) {
  if (prev == null) return [];
  const out = [];
  for (const s of next) {
    if (s.hedgeVenues.length === 0 || opts.tracked.includes(s.hedgeUnderlying ?? s.symbol)) continue;
    const before = prev.get(s.symbol);
    if (!before) continue;
    const usd3 = (v) => v == null ? "\u2013" : `$${Math.round(v).toLocaleString("en-US")}`;
    const beforeKnown = before.spot != null && (before.callCapacityUsd != null || before.putCapacityUsd != null);
    if (beforeKnown && capacity(s) >= opts.thresholdUsd && capacity(before) < opts.thresholdUsd) {
      out.push(`\u{1F331} Olive ${s.symbol} pool funded: calls ${usd3(s.callCapacityUsd)} \xB7 puts ${usd3(s.putCapacityUsd)} free (was ${usd3(Math.max(before.callCapacityUsd ?? 0, before.putCapacityUsd ?? 0))}) \u2014 hedge on ${s.hedgeVenues.join(", ")} (${s.hedgeUnderlying}). Add it to UNDERLYINGS to price it.`);
    }
    const sessionBound = (opts.sessionBound ?? []).includes(s.hedgeUnderlying ?? s.symbol);
    if (s.spot != null && before.spot == null && capacity(s) >= opts.thresholdUsd && !sessionBound) {
      out.push(`\u{1F50C} Olive ${s.symbol} execution oracle is live again (spot ${s.spot}) \u2014 capacity calls ${usd3(s.callCapacityUsd)} \xB7 puts ${usd3(s.putCapacityUsd)}; hedge on ${s.hedgeVenues.join(", ")}.`);
    }
  }
  return out;
}
var OlivePoolWatcher = class {
  constructor(opts) {
    this.opts = opts;
  }
  opts;
  latestByPool = null;
  timer = null;
  running = false;
  latest() {
    return [...this.latestByPool?.values() ?? []].sort((a, b2) => capacity(b2) - capacity(a));
  }
  start() {
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), this.opts.sweepIntervalMs);
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  async sweep(now = Date.now()) {
    if (this.running) return;
    this.running = true;
    try {
      const symbols2 = await (this.opts.fetchMarkets ?? fetchOliveMarkets)();
      const next = [];
      for (const sym of symbols2) {
        const file = await (this.opts.fetchFile ?? ((s) => fetchOliveMarketFile("https://olive.exchange/public/market", s)))(sym).catch(() => null);
        const prev = this.latestByPool?.get(sym);
        next.push(readFailed(file) && prev ? prev : snapshotPool(sym, file, now));
        if (this.opts.spacingMs) await sleep(this.opts.spacingMs);
      }
      const alerts = poolAlerts(this.latestByPool, next, this.opts);
      this.latestByPool = new Map(next.map((s) => [s.symbol, s]));
      for (const text of alerts) {
        console.log(`[olive-pools] ${text}`);
        await this.opts.notify?.(text);
      }
    } catch (err) {
      console.warn("[olive-pools] sweep failed:", err instanceof Error ? err.message : err);
    } finally {
      this.running = false;
    }
  }
};
async function fetchOliveMarkets() {
  const res = await fetchWithTimeout(OLIVE_MARKETS_URL, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`Olive markets.json: HTTP ${res.status}`);
  const list2 = await res.json();
  return list2.map((m) => m.symbol?.split("/")[0] ?? "").filter((s) => s !== "" && s !== "USDC" && s !== "EURC");
}

// src/usdtRate.ts
var URL = "https://www.okx.com/api/v5/market/index-tickers?instId=USDT-USD";
var BAND = [0.5, 1.5];
var UsdtRate = class {
  constructor(refreshMs = 6e4, read = async () => {
    const res = await fetchWithTimeout(URL, { headers: { Accept: "application/json" } }, 3e3);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }) {
    this.refreshMs = refreshMs;
    this.read = read;
  }
  refreshMs;
  read;
  value = null;
  readAt = 0;
  inFlight = null;
  latest() {
    return this.value;
  }
  /** Never throws; one read in flight. Await it only while `latest()` is null. */
  refresh(now = Date.now()) {
    if (this.inFlight) return this.inFlight;
    if (this.value != null && now - this.readAt < this.refreshMs) return Promise.resolve();
    this.inFlight = this.read().then((raw) => {
      const px3 = Number(raw?.data?.[0]?.idxPx);
      if (!(px3 > BAND[0] && px3 < BAND[1])) throw new Error(`unusable price ${px3}`);
      this.value = px3;
      this.readAt = now;
    }).catch((err) => console.warn("[usdt-rate] read failed:", err instanceof Error ? err.message : err)).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }
};

// src/callputRecorder.ts
import { appendFile } from "node:fs/promises";

// src/adapters/callputEvents.ts
var CALLPUT_POSITION_MANAGER = "0x83B04701B227B045CBBAF921377137fF595a54af";
var CALLPUT_TOPICS = {
  requestKey: "0xd829e644",
  openRequest: "0xf75a855b",
  openExecuted: "0x3622edc8",
  openCancelled: "0x91a06f66",
  closeRequest: "0x88ea9077",
  closeExecuted: "0xe00e5d5c"
};
function decodeCallputTokenId(word) {
  const x = BigInt(word.startsWith("0x") ? word : `0x${word}`);
  const legCount = Number(x >> 194n & 3n) + 1;
  const legs = [];
  for (let i = 0; i < legCount; i++) {
    const leg = x >> 194n - 48n * BigInt(i + 1) & (1n << 48n) - 1n;
    legs.push({ isBuy: leg >> 47n === 1n, strike: Number(leg >> 1n & (1n << 46n) - 1n), isCall: (leg & 1n) === 1n });
  }
  return {
    underlyingIndex: Number(x >> 240n),
    expiryTs: Number(x >> 200n & (1n << 40n) - 1n) * 1e3,
    strategy: Number(x >> 196n & 15n),
    legs,
    vaultIndex: Number(x & 3n)
  };
}
function describeLegs(legs) {
  return legs.map((l) => `${l.isBuy ? "buy" : "sell"} ${l.strike}${l.isCall ? "C" : "P"}`).join(" / ");
}
function sizeDecimals(underlying) {
  return underlying === "BTC" ? 8 : 18;
}
var words = (data) => {
  const out = [];
  for (let i = 2; i + 64 <= data.length; i += 64) out.push(data.slice(i, i + 64));
  return out;
};
var addr = (topic) => `0x${(topic ?? "").slice(26)}`.toLowerCase();
var big = (w) => w ? BigInt(`0x${w}`) : 0n;
function decodeCallputLog(log) {
  const t0 = log.topics[0]?.slice(0, 10).toLowerCase();
  const w = words(log.data);
  const account = addr(log.topics[1]);
  switch (t0) {
    case CALLPUT_TOPICS.requestKey:
      return { type: "requestKey", account, key: log.topics[2] ?? "", isOpen: big(log.topics[3]?.slice(2)) === 1n };
    case CALLPUT_TOPICS.openRequest:
      return { type: "openRequest", account, token: decodeCallputTokenId(w[4]), minSizeRaw: big(w[5]), amountInRaw: big(w[7]) };
    case CALLPUT_TOPICS.openExecuted:
      return { type: "openExecuted", account, token: decodeCallputTokenId(w[0]), sizeRaw: big(w[1]), amountInRaw: big(w[3]) };
    case CALLPUT_TOPICS.openCancelled:
      return { type: "openCancelled", account, token: decodeCallputTokenId(w[4]), amountInRaw: big(w[6]) };
    case CALLPUT_TOPICS.closeRequest:
      return { type: "closeRequest", account, token: decodeCallputTokenId(w[0]), sizeRaw: big(w[1]) };
    case CALLPUT_TOPICS.closeExecuted:
      return { type: "closeExecuted", account, token: decodeCallputTokenId(w[0]), sizeRaw: big(w[1]), amountOutRaw: big(w[3]) };
    default:
      return null;
  }
}
var toUnits = (raw, decimals) => Number(raw) / 10 ** decimals;
var USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
var TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
var pad32 = (a) => `0x${a.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
function isCreditSpread(legs) {
  const sold = legs.find((l) => !l.isBuy);
  const bought = legs.find((l) => l.isBuy);
  if (!sold || !bought || legs.length !== 2) return false;
  return sold.isCall ? sold.strike < bought.strike : sold.strike > bought.strike;
}
function creditRawIn(logs, account) {
  let raw = 0n;
  for (const l of logs) {
    if (l.address.toLowerCase() === USDC_BASE && l.topics[0] === TRANSFER_TOPIC) {
      if (l.topics[1]?.toLowerCase() === pad32(CALLPUT_POSITION_MANAGER) && l.topics[2]?.toLowerCase() === pad32(account)) raw += BigInt(l.data);
    } else if (l.address.toLowerCase() === CALLPUT_POSITION_MANAGER.toLowerCase()) {
      const e = decodeCallputLog({ blockNumber: "0x0", transactionHash: "", topics: l.topics, data: l.data });
      if (e?.type === "closeExecuted" && e.account === account.toLowerCase()) raw -= e.amountOutRaw;
    }
  }
  return raw > 0n ? raw : 0n;
}

// src/callputRecorder.ts
var MAX_RANGE = 5e3;
function legSum(legs, side) {
  let sum = 0;
  for (const l of legs) {
    if (l.mark == null || l.rpBuy == null || l.rpSell == null) return null;
    const paying = side === "open" ? l.isBuy : !l.isBuy;
    sum += paying ? l.mark * (1 + l.rpBuy) : -l.mark * (1 - l.rpSell);
  }
  return sum;
}
var CallputRecorder = class {
  constructor(opts) {
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => fetchWithTimeout(url, init));
  }
  opts;
  fetchImpl;
  records = [];
  pending = /* @__PURE__ */ new Map();
  blockTimes = /* @__PURE__ */ new Map();
  lastBlock = null;
  timer = null;
  busy = false;
  feed = null;
  symbols = /* @__PURE__ */ new Map();
  rpcId = 0;
  lastError = null;
  start() {
    if (this.timer) return;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.opts.pollMs ?? 15e3);
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  /** Newest first. */
  latest(limit = 200) {
    return this.records.slice(-limit).reverse();
  }
  async poll() {
    if (this.busy) return;
    this.busy = true;
    try {
      const head = parseInt(await this.rpc("eth_blockNumber", []), 16);
      let from = this.lastBlock == null ? Math.max(0, head - (this.opts.backfillBlocks ?? 3e3)) : this.lastBlock + 1;
      while (from <= head) {
        const to = Math.min(head, from + MAX_RANGE - 1);
        const logs = await this.rpc("eth_getLogs", [{ fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`, address: CALLPUT_POSITION_MANAGER }]);
        for (const log of logs) await this.handle(log);
        this.lastBlock = to;
        from = to + 1;
      }
      this.lastError = null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      this.busy = false;
    }
  }
  async handle(log) {
    const e = decodeCallputLog(log);
    if (!e || e.type === "requestKey") return;
    const bts = log.blockTimestamp;
    const ts = bts != null ? (typeof bts === "string" ? parseInt(bts, 16) : bts) * 1e3 : await this.blockTime(parseInt(log.blockNumber, 16));
    const key = (kind2) => `${kind2}|${e.account}|${e.token.expiryTs}|${describeLegs(e.token.legs)}`;
    if (e.type === "openRequest" || e.type === "closeRequest") {
      const kind2 = e.type === "openRequest" ? "open" : "close";
      const snapshot = await this.snapshot(e.token.underlyingIndex, e.token.expiryTs, e.token.legs).catch(() => null);
      const list2 = this.pending.get(key(kind2)) ?? [];
      list2.push({ event: e, ts, tx: log.transactionHash, snapshot });
      this.pending.set(key(kind2), list2);
      return;
    }
    const kind = e.type === "closeExecuted" ? "close" : "open";
    const req = this.pending.get(key(kind))?.shift() ?? null;
    if (req && this.pending.get(key(kind))?.length === 0) this.pending.delete(key(kind));
    await this.symbolsReady();
    const underlying = this.symbols.get(e.token.underlyingIndex) ?? `#${e.token.underlyingIndex}`;
    const dec = sizeDecimals(underlying);
    const size = e.type === "openCancelled" ? null : toUnits(e.sizeRaw, dec);
    const usdc = toUnits(e.type === "closeExecuted" ? e.amountOutRaw : e.amountInRaw, 6);
    let creditUsdc = null;
    if (e.type === "openExecuted" && isCreditSpread(e.token.legs)) creditUsdc = await this.creditIn(log.transactionHash, e.account).catch(() => null);
    const credit = creditUsdc != null && creditUsdc > 0;
    const perUnit = size != null && size > 0 ? credit ? creditUsdc / size : usdc / size : null;
    const sum = req?.snapshot ? legSum(req.snapshot.legs, kind) : null;
    const predictedPerUnit = sum == null ? null : kind === "open" && !credit ? sum : -sum;
    const record = {
      kind,
      outcome: e.type === "openCancelled" ? "cancelled" : "executed",
      account: e.account,
      underlying,
      expiryTs: e.token.expiryTs,
      legs: describeLegs(e.token.legs),
      requestTx: req?.tx ?? null,
      requestTs: req?.ts ?? null,
      outcomeTx: log.transactionHash,
      outcomeTs: ts,
      latencyMs: req ? ts - req.ts : null,
      size,
      usdc,
      creditUsdc: credit ? creditUsdc : null,
      perUnit,
      predictedPerUnit,
      snapshot: req?.snapshot ?? null
    };
    this.records.push(record);
    if (this.records.length > (this.opts.keep ?? 500)) this.records.shift();
    if (this.opts.file) await appendFile(this.opts.file, `${JSON.stringify(record)}
`).catch(() => void 0);
  }
  /** USDC sent from the PositionManager to the account in this transaction (a sell spread's credit). */
  async creditIn(tx, account) {
    const receipt = await this.rpc("eth_getTransactionReceipt", [tx]);
    return toUnits(creditRawIn(receipt.logs, account), 6);
  }
  async snapshot(index, expiryTs, legs) {
    const feed = await this.readFeed();
    const underlying = this.symbols.get(index);
    if (!underlying) return null;
    const chain = feed.data?.market?.[underlying]?.options?.[String(expiryTs / 1e3)];
    return {
      takenAt: Date.now(),
      feedTs: feed.lastUpdatedAt ? Date.parse(feed.lastUpdatedAt) : null,
      spot: feed.data?.spotIndices?.[underlying] ?? null,
      legs: legs.map((l) => {
        const o = (l.isCall ? chain?.call : chain?.put)?.find((x) => x.strikePrice === l.strike);
        return { ...l, mark: o?.markPrice ?? null, rpBuy: o?.riskPremiumRateForBuy ?? null, rpSell: o?.riskPremiumRateForSell ?? null, iv: o?.markIv ?? null };
      })
    };
  }
  /** The feed, read at most once per 10 s; also refreshes the index → symbol map. */
  async readFeed() {
    if (this.feed && Date.now() - this.feed.at < 1e4) return this.feed.body;
    const res = await this.fetchImpl(this.opts.feedUrl);
    if (!res.ok) throw new Error(`Callput feed HTTP ${res.status}`);
    const body = await res.json();
    this.feed = { at: Date.now(), body };
    for (const [symbol, m] of Object.entries(body.data?.market ?? {})) {
      for (const chain of Object.values(m.options ?? {})) {
        const first = [...chain.call ?? [], ...chain.put ?? []].find((o) => o.optionId);
        if (first?.optionId) {
          this.symbols.set(parseInt(first.optionId.slice(2, 6), 16), symbol);
          break;
        }
      }
    }
    return body;
  }
  async symbolsReady() {
    if (this.symbols.size === 0) await this.readFeed().catch(() => void 0);
  }
  async blockTime(n) {
    const cached = this.blockTimes.get(n);
    if (cached != null) return cached;
    const b2 = await this.rpc("eth_getBlockByNumber", [`0x${n.toString(16)}`, false]);
    const ts = parseInt(b2.timestamp, 16) * 1e3;
    this.blockTimes.set(n, ts);
    if (this.blockTimes.size > 1e3) this.blockTimes.delete(this.blockTimes.keys().next().value);
    return ts;
  }
  async rpc(method, params) {
    const res = await this.fetchImpl(this.opts.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.rpcId, method, params })
    });
    const body = await res.json();
    if (body.result === void 0) throw new Error(`${method}: ${body.error?.message ?? `HTTP ${res.status}`}`);
    return body.result;
  }
};
function summarizeCallputFills(records, maxAgeMs = 6e4) {
  const usable = records.filter(
    (r) => r.outcome === "executed" && r.perUnit != null && r.predictedPerUnit != null && r.snapshot && r.requestTs != null && r.snapshot.takenAt - r.requestTs <= maxAgeMs
  );
  const diffs = usable.map((r) => r.perUnit - r.predictedPerUnit).sort((a, b2) => a - b2);
  const rel = usable.filter((r) => Math.abs(r.predictedPerUnit) > 0).map((r) => (r.perUnit - r.predictedPerUnit) / Math.abs(r.predictedPerUnit)).sort((a, b2) => a - b2);
  const median3 = (xs) => xs.length === 0 ? null : xs[Math.floor(xs.length / 2)];
  return {
    records: records.length,
    executed: records.filter((r) => r.outcome === "executed").length,
    cancelled: records.filter((r) => r.outcome === "cancelled").length,
    comparable: usable.length,
    medianDiffPerUnit: median3(diffs),
    medianRelDiff: median3(rel)
  };
}

// src/rfqPrints.ts
var num10 = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
var str2 = (v) => typeof v === "string" && v !== "" ? v : null;
function parseDeriveRfqPrints(raw, underlying, pairKeyFor) {
  const trades = raw?.trades;
  if (!Array.isArray(trades)) return [];
  const takers = trades.filter((t) => t != null && typeof t === "object" && str2(t.rfq_id) != null && t.liquidity_role === "taker");
  const legsPerRfq = /* @__PURE__ */ new Map();
  for (const t of takers) legsPerRfq.set(`${t.rfq_id}|${t.timestamp}`, (legsPerRfq.get(`${t.rfq_id}|${t.timestamp}`) ?? 0) + 1);
  const out = [];
  for (const t of takers) {
    const tradeId = str2(t.trade_id);
    const instrumentId = str2(t.instrument_name);
    const ts = num10(t.timestamp);
    const price = num10(t.trade_price);
    const side = t.direction === "buy" || t.direction === "sell" ? t.direction : null;
    if (!tradeId || !instrumentId || ts == null || price == null || !(price > 0) || !side) continue;
    const mark = num10(t.mark_price);
    const m = mark != null && mark > 0 ? mark : null;
    out.push({
      id: `derive:${tradeId}`,
      venue: "derive",
      ts,
      underlying,
      instrumentId,
      pairKey: pairKeyFor(instrumentId),
      side,
      price,
      size: num10(t.trade_amount),
      mark: m,
      vsMark: m != null ? (price - m) / m : null,
      legs: legsPerRfq.get(`${t.rfq_id}|${t.timestamp}`) ?? 1
    });
  }
  return out;
}
function parseOkxRfqPrints(raw, spots, coinPerContract, pairKeyFor) {
  const blocks = raw?.data;
  if (!Array.isArray(blocks)) return [];
  const byFamily = new Map(Object.entries(OKX_FAMILIES).map(([u, f]) => [f.family, { underlying: u, usd: f.usd }]));
  const out = [];
  for (const b2 of blocks) {
    const blockId = str2(b2?.blockTdId);
    const ts = num10(b2?.cTime);
    const legs = Array.isArray(b2?.legs) ? b2.legs : [];
    if (!blockId || ts == null) continue;
    for (const l of legs) {
      const instId = str2(l?.instId);
      if (!instId || !/-\d{6}-[\d.]+-[CP]$/.test(instId)) continue;
      const fam = byFamily.get(instId.split("-").slice(0, 2).join("-"));
      const px3 = num10(l.px);
      const side = l.side === "buy" || l.side === "sell" ? l.side : null;
      if (!fam || px3 == null || !(px3 > 0) || !side) continue;
      const fx = fam.usd ? 1 : spots[fam.underlying] ?? null;
      if (fx == null || !(fx > 0)) continue;
      const sz = num10(l.sz);
      const per = coinPerContract(instId);
      out.push({
        id: `okx:${blockId}:${str2(l.tradeId) ?? instId}`,
        venue: "okx",
        ts,
        underlying: fam.underlying,
        instrumentId: instId,
        pairKey: pairKeyFor(instId),
        side,
        price: px3 * fx,
        size: sz != null && per != null ? sz * per : null,
        mark: null,
        vsMark: null,
        legs: legs.length,
        ...str2(b2.strategy) ? { strategy: str2(b2.strategy) } : {}
      });
    }
  }
  return out;
}
function median(xs) {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b2) => a - b2);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function summarizeRfqPrints(prints) {
  const groups = /* @__PURE__ */ new Map();
  for (const p of prints) {
    const k = `${p.venue}|${p.underlying}`;
    const g = groups.get(k);
    if (g) g.push(p);
    else groups.set(k, [p]);
  }
  return [...groups.values()].map((g) => {
    const vs = (side) => g.filter((p) => p.side === side && p.vsMark != null).map((p) => p.vsMark);
    return {
      venue: g[0].venue,
      underlying: g[0].underlying,
      count: g.length,
      buys: g.filter((p) => p.side === "buy").length,
      sells: g.filter((p) => p.side === "sell").length,
      medianBuyVsMark: median(vs("buy")),
      medianSellVsMark: median(vs("sell")),
      lastTs: Math.max(...g.map((p) => p.ts))
    };
  }).sort((a, b2) => b2.count - a.count);
}
var MAX_BACKOFF_MS = 15 * 6e4;
var RfqPrints = class {
  constructor(opts) {
    this.opts = opts;
  }
  opts;
  prints = /* @__PURE__ */ new Map();
  timer = null;
  running = false;
  fails = { derive: 0, okx: 0 };
  nextAt = { derive: 0, okx: 0 };
  lastPollAt = null;
  lastError = { derive: null, okx: null };
  now() {
    return this.opts.now?.() ?? Date.now();
  }
  start() {
    if (this.timer) return;
    const tick = () => {
      void this.poll().finally(() => {
        if (this.timer) this.timer = setTimeout(tick, this.opts.pollMs ?? 6e4);
      });
    };
    this.timer = setTimeout(tick, 3e4);
  }
  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
  failed(venue, err) {
    this.fails[venue] += 1;
    this.lastError[venue] = err instanceof Error ? err.message : String(err);
    this.nextAt[venue] = this.now() + Math.min(MAX_BACKOFF_MS, (this.opts.pollMs ?? 6e4) * 2 ** this.fails[venue]);
  }
  add(rows) {
    for (const r of rows) if (!this.prints.has(r.id)) this.prints.set(r.id, r);
  }
  async poll() {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.now();
      if (this.opts.derive && now >= this.nextAt.derive) {
        let failed = false;
        for (const u of this.opts.deriveUnderlyings()) {
          try {
            this.add(parseDeriveRfqPrints(await this.opts.derive.publicTradeHistory(u, 100), u, (id) => this.opts.pairKeyFor("derive", id)));
          } catch (err) {
            failed = true;
            this.failed("derive", err);
            break;
          }
        }
        if (!failed) this.fails.derive = 0, this.lastError.derive = null;
      }
      if (this.opts.okx && now >= this.nextAt.okx) {
        try {
          const okx = this.opts.okx;
          this.add(parseOkxRfqPrints(await okx.rfqPublicTrades(100), this.opts.spots(), (id) => okx.coinPerContract(id), (id) => this.opts.pairKeyFor("okx", id)));
          this.fails.okx = 0;
          this.lastError.okx = null;
        } catch (err) {
          this.failed("okx", err);
        }
      }
      this.trim(this.now());
      this.lastPollAt = this.now();
    } finally {
      this.running = false;
    }
  }
  trim(now) {
    const cutoff = now - (this.opts.retentionMs ?? 24 * 36e5);
    for (const [id, p] of this.prints) if (p.ts < cutoff) this.prints.delete(id);
    const cap = this.opts.cap ?? 2e3;
    if (this.prints.size > cap) {
      const drop = [...this.prints.values()].sort((a, b2) => a.ts - b2.ts).slice(0, this.prints.size - cap);
      for (const p of drop) this.prints.delete(p.id);
    }
  }
  /** Newest first. */
  list(underlying = null) {
    return [...this.prints.values()].filter((p) => underlying == null || p.underlying === underlying).sort((a, b2) => b2.ts - a.ts).map(({ id: _id, ...p }) => p);
  }
};

// src/signals/bestVenue.ts
var positive = (v) => v != null && Number.isFinite(v) && v > 0 ? v : null;
function effectivePrices(row, venue, ctx) {
  const q = row.legs[venue]?.quote;
  const fee = ctx.fees[venue];
  const none = { buyEff: null, sellEff: null, flags: [] };
  if (!q || !fee) return none;
  const spec = VENUE_SPECS[venue];
  const amm = spec.quoteKind === "amm_synthetic";
  if (!amm && q.ts < ctx.now - ctx.staleQuoteMs) return none;
  if (row.expiryTs - ctx.now < spec.tradingCutoffMs) return none;
  const feeCtx = { notional: ctx.spot ?? row.strike, underlying: row.underlying, kind: row.kind, strike: row.strike, tteDays: (row.expiryTs - ctx.now) / 864e5 };
  const ask = amm ? positive(q.mark) : positive(q.ask);
  const bid = amm || !spec.canSell(row.underlying) ? null : positive(q.bid);
  return {
    buyEff: ask != null ? ask + fee.perContract({ ...feeCtx, legPrice: ask, side: "buy" }) : null,
    sellEff: bid != null ? bid - fee.perContract({ ...feeCtx, legPrice: bid, side: "sell" }) : null,
    flags: (q.flags ?? []).filter((f) => !NON_EXECUTABLE_FLAGS.has(f))
  };
}

// src/rfqFlips.ts
var FLIP_MIN_AT_MARK_USDC = 25;
var ROUGH_CUSHION = 0.25;
var ROUGH_MIN_MARK_OF_SPOT = 1e-3;
var FILL_WINDOW_MS = 48 * 36e5;
var MIN_FILLS = 2;
var NEIGHBOUR_LN = 0.25;
var EVIDENCE_TTL_MS = 10 * 6e4;
var EVIDENCE_RETRY_MS = 6e4;
var MAX_READS_PER_CYCLE = 2;
var MAX_FILLS_CHECKED = 6;
var REALERT_MS = 60 * 6e4;
var NOT_A_HEDGE = /* @__PURE__ */ new Set(["reference_venue", "indicative_quote", "wrapper_basis"]);
var positive2 = (v) => v != null && Number.isFinite(v) && v > 0 ? v : null;
var chainKey = (r) => `${r.underlying}|${r.expiryTs}|${r.kind}`;
function deriveChains(rows) {
  const chains = /* @__PURE__ */ new Map();
  for (const r of rows) {
    const q = r.legs.derive?.quote;
    if (!positive2(q?.mark) || !(positive2(q?.bid) || positive2(q?.ask))) continue;
    const k = chainKey(r);
    const list2 = chains.get(k);
    if (list2) list2.push(r);
    else chains.set(k, [r]);
  }
  return chains;
}
function neighboursOf(row, sellBook, chains) {
  let past = 0;
  let quoted = 0;
  for (const r of chains.get(chainKey(row)) ?? []) {
    if (r.strike === row.strike || Math.abs(Math.log(r.strike / row.strike)) > NEIGHBOUR_LN) continue;
    const q = r.legs.derive.quote;
    const p = positive2(sellBook ? q.bid : q.ask);
    if (p == null) continue;
    quoted++;
    if (sellBook ? p > q.mark : p < q.mark) past++;
  }
  return { past, quoted };
}
function round(v, dp = 4) {
  const k = 10 ** dp;
  return Math.round(v * k) / k;
}
function candidates(rows, chains, ctx) {
  const fee = ctx.fees.derive;
  if (!fee) return [];
  const out = [];
  for (const row of rows) {
    const leg = row.legs.derive;
    const q = leg?.quote;
    const mark = positive2(q?.mark);
    if (!leg || !q || mark == null || row.expiryTs <= ctx.now) continue;
    if ((leg.strikeOffset ?? 0) !== 0 || (leg.expiryOffsetDays ?? 0) !== 0) continue;
    if (!((q.bid ?? 0) > mark || (positive2(q.ask) ?? Infinity) < mark)) continue;
    const spot = ctx.spots[row.underlying] ?? null;
    const pricing = { fees: ctx.fees, spot, now: ctx.now, staleQuoteMs: ctx.staleQuoteMs };
    const eff = effectivePrices(row, "derive", pricing);
    const feeCtx = { notional: spot ?? row.strike, underlying: row.underlying, kind: row.kind, strike: row.strike, tteDays: (row.expiryTs - ctx.now) / 864e5 };
    for (const direction of ["sell_book", "buy_book"]) {
      const sellBook = direction === "sell_book";
      const bookEff = sellBook ? eff.sellEff : eff.buyEff;
      const bookPrice = positive2(sellBook ? q.bid : q.ask);
      const size = positive2(sellBook ? q.bidSize : q.askSize);
      if (bookEff == null || bookPrice == null || size == null) continue;
      const rfqSide = sellBook ? "buy" : "sell";
      const orderFees = 2 * fee.perOrder;
      const netAt = (rfqPrice) => {
        const f = fee.perContract({ ...feeCtx, legPrice: rfqPrice, side: rfqSide });
        return sellBook ? bookEff - rfqPrice - f : rfqPrice - f - bookEff;
      };
      const atMarkUsdc = netAt(mark) * size - orderFees;
      if (!(atMarkUsdc >= FLIP_MIN_AT_MARK_USDC)) continue;
      const read = ctx.fillsFor(leg.instrumentId ?? q.instrumentId, rfqSide);
      const fills = (read ?? []).filter((f) => f.side === rfqSide && f.ts >= ctx.now - FILL_WINDOW_MS);
      const vsMark = fills.length > 0 ? sellBook ? Math.max(...fills.map((f) => f.vsMark)) : Math.min(...fills.map((f) => f.vsMark)) : spot != null && mark >= spot * ROUGH_MIN_MARK_OF_SPOT ? sellBook ? ROUGH_CUSHION : -ROUGH_CUSHION : null;
      const base = { row, instrumentId: leg.instrumentId ?? q.instrumentId, rfqSide, direction, atMarkUsdc };
      const estPrice = vsMark != null ? mark * (1 + vsMark) : null;
      const net = estPrice != null && estPrice > 0 ? netAt(estPrice) : null;
      const total = net != null ? net * size - orderFees : null;
      if (estPrice == null || net == null || total == null || !(total > 0)) {
        out.push({ ...base, flip: null });
        continue;
      }
      let otherMark = null;
      let hedge = null;
      for (const v of VENUE_ORDER) {
        const o = v === "derive" ? null : row.legs[v];
        if (!o?.quote || (o.strikeOffset ?? 0) !== 0 || (o.expiryOffsetDays ?? 0) !== 0) continue;
        if (o.quote.flags?.some((f) => NOT_A_HEDGE.has(f))) continue;
        const kind = VENUE_SPECS[v].quoteKind;
        if (kind === "amm_synthetic" || kind === "indicative") continue;
        const m = positive2(o.quote.mark);
        if (m != null && o.quote.ts >= ctx.now - ctx.staleQuoteMs && (otherMark == null || (sellBook ? m > otherMark.mark : m < otherMark.mark))) {
          otherMark = { venue: v, mark: round(m) };
        }
        const oe = effectivePrices(row, v, pricing);
        const p = sellBook ? oe.buyEff : oe.sellEff;
        if (p != null && (sellBook ? p < bookEff : p > bookEff) && (hedge == null || (sellBook ? p < hedge.priceEff : p > hedge.priceEff))) {
          hedge = { venue: v, priceEff: round(p) };
        }
      }
      const testedSize = round(Math.min(size, fills.reduce((s, f) => s + f.size, 0)), 6);
      const testedNetUsdc = testedSize > 0 ? round(net * testedSize - orderFees, 2) : null;
      const neighbours = neighboursOf(row, sellBook, chains);
      const weak = [];
      if (fills.length < MIN_FILLS) weak.push("few_fills");
      if (otherMark != null && (sellBook ? bookEff <= otherMark.mark : bookEff >= otherMark.mark)) weak.push("other_mark");
      if (neighbours.past * 2 > neighbours.quoted) weak.push("neighbours");
      if (testedNetUsdc == null || testedNetUsdc < ctx.minTestedUsdc) weak.push("small_size");
      const rfqFee = fee.perContract({ ...feeCtx, legPrice: estPrice, side: rfqSide });
      const perOrders = orderFees / (testedSize > 0 ? testedSize : size);
      out.push({
        ...base,
        flip: {
          pairKey: row.pairKey,
          underlying: row.underlying,
          expiryDate: row.expiryDate,
          expiryTs: row.expiryTs,
          strike: row.strike,
          kind: row.kind,
          venue: "derive",
          direction,
          bookPrice,
          size,
          mark: round(mark),
          otherMark,
          neighbours,
          weak,
          rfqPriceEst: round(estPrice),
          evidence: fills.length > 0 ? "fills" : "rough",
          evidenceRead: read !== void 0,
          fills: fills.length,
          lastFillTs: fills.length > 0 ? Math.max(...fills.map((f) => f.ts)) : null,
          priceToBeat: round(sellBook ? bookEff - rfqFee - perOrders : bookEff + rfqFee + perOrders),
          totalNetUsdc: round(total, 2),
          testedSize,
          testedNetUsdc,
          exitPrice: sellBook ? null : positive2(q.bid),
          // What the first leg costs: the option bought, held only until the second leg.
          cashUsdc: round((sellBook ? estPrice : bookPrice) * size, 2),
          orderFeesUsdc: orderFees,
          hedge
        }
      });
    }
  }
  return out;
}
var listed = (found) => found.flatMap((c) => c.flip ? [c.flip] : []).sort((a, b2) => Math.sign(a.weak.length) - Math.sign(b2.weak.length) || (b2.testedNetUsdc ?? -Infinity) - (a.testedNetUsdc ?? -Infinity) || b2.totalNetUsdc - a.totalNetUsdc);
var usd = (v) => `$${v.toLocaleString("en-US", { maximumFractionDigits: Math.abs(v) < 100 ? 2 : 0 })}`;
function formatFlip(f, now) {
  const sellBook = f.direction === "sell_book";
  const premium = Math.abs(f.rfqPriceEst / f.mark - 1) * 100;
  const evidence = f.evidence === "fills" ? `the worst of ${f.fills} RFQ fill${f.fills === 1 ? "" : "s"} checked on this contract, last ${((now - f.lastFillTs) / 36e5).toFixed(1)} h ago` : `a guess (${premium.toFixed(0)}% ${sellBook ? "over" : "under"} mark): no recent RFQ fill on this contract`;
  const size = f.testedSize > 0 ? f.testedSize : f.size;
  const net = f.testedNetUsdc ?? f.totalNetUsdc;
  const quoteFirst = sellBook ? `Get the RFQ quote first: buy ${size} by RFQ only below ${usd(f.priceToBeat)}, then sell to that bid.` : `Get the RFQ quote first: buy the offer only if a maker pays more than ${usd(f.priceToBeat)} for ${size}.`;
  const stuck = sellBook ? "The bid can vanish after the first leg; you would then hold an option you paid for." : f.exitPrice != null ? `If the maker is gone by then, Derive's best bid is ${usd(f.exitPrice)}: selling back there loses about ${usd((f.bookPrice - f.exitPrice) * size)}.` : "If the maker is gone by then, Derive has no bid to sell back to; you would hold an option you paid for.";
  return [
    `\u{1F501} DERIVE FLIP \u2014 ${f.pairKey}: about ${usd(net)} after fees on ${size}, the size makers filled in 48 h`,
    `${sellBook ? "Someone bids" : "Someone offers at"} ${usd(f.bookPrice)} for ${f.size} (mark ${usd(f.mark)}).`,
    quoteFirst,
    `Estimated RFQ price ${usd(f.rfqPriceEst)}: ${evidence}. Not a quote.`,
    `Needs ${usd(f.cashUsdc / f.size * size)} until the second leg. ${stuck}`,
    ...f.hedge ? [`Also ${sellBook ? "cheaper to buy" : "dearer to sell"} on ${VENUE_SPECS[f.hedge.venue].label} at ${usd(f.hedge.priceEff)} after fees, held to expiry.`] : []
  ].join("\n");
}
var FlipWatch = class {
  constructor(opts) {
    this.opts = opts;
  }
  opts;
  /** By contract and side. */
  evidence = /* @__PURE__ */ new Map();
  streak = /* @__PURE__ */ new Map();
  alerted = /* @__PURE__ */ new Map();
  running = false;
  state = { ts: null, flips: [] };
  lastError = null;
  latest() {
    return { ...this.state, lastError: this.lastError };
  }
  /** One cycle's rows. Reads fill evidence for the best unread contracts, then lists and alerts. */
  async observe(rows, pricing) {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.opts.now?.() ?? Date.now();
      const ctx = { ...pricing, now, minTestedUsdc: this.opts.alertMinUsdc, fillsFor: (id, side) => this.evidence.get(`${id}|${side}`)?.fills ?? void 0 };
      const key = (c) => `${c.instrumentId}|${c.rfqSide}`;
      const all = [...rows];
      const chains = deriveChains(all);
      const found = candidates(all, chains, ctx);
      for (const [k, e] of this.evidence) if (now - e.at > EVIDENCE_TTL_MS && !found.some((c) => key(c) === k)) this.evidence.delete(k);
      const rank = (c) => c.flip ? 0 : this.evidence.has(key(c)) ? 2 : 1;
      found.sort((a, b2) => rank(a) - rank(b2) || (b2.flip?.totalNetUsdc ?? 0) - (a.flip?.totalNetUsdc ?? 0) || b2.atMarkUsdc - a.atMarkUsdc);
      const byContract = /* @__PURE__ */ new Map();
      for (const c of found) if (!byContract.has(key(c))) byContract.set(key(c), c);
      const due = [...byContract.values()].filter((c) => {
        const e = this.evidence.get(key(c));
        return !e || now - e.at > (e.fills ? EVIDENCE_TTL_MS : EVIDENCE_RETRY_MS);
      });
      for (const c of due.slice(0, MAX_READS_PER_CYCLE)) await this.readFills(c.instrumentId, c.rfqSide, c.row.underlying, now);
      const flips = listed(candidates(new Set(found.map((c) => c.row)), chains, ctx));
      this.state = { ts: now, flips };
      await this.alert(flips, now);
    } finally {
      this.running = false;
    }
  }
  /** The contract's recent single-leg RFQ fills on one side: a package's leg prices are an allocation, not a market. */
  async readFills(instrumentId, side, underlying, now) {
    const key = `${instrumentId}|${side}`;
    try {
      const own = parseDeriveRfqPrints(await this.opts.source.instrumentTradeHistory(instrumentId), underlying, () => null);
      const recent = own.filter((p) => p.instrumentId === instrumentId && p.side === side && p.vsMark != null && p.ts >= now - FILL_WINDOW_MS).sort((a, b2) => b2.ts - a.ts);
      const fills = [];
      for (const p of recent.slice(0, MAX_FILLS_CHECKED)) {
        const at = parseDeriveRfqPrints(await this.opts.source.optionTradesAt(underlying, p.ts), underlying, () => null);
        if (at.find((x) => x.id === p.id)?.legs === 1) fills.push({ ts: p.ts, side, size: positive2(p.size) ?? 0, vsMark: p.vsMark });
      }
      this.evidence.set(key, { at: now, fills });
      this.lastError = null;
    } catch (err) {
      this.evidence.set(key, { at: now, fills: null });
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }
  async alert(flips, now) {
    const min = this.opts.alertMinUsdc;
    const good = flips.filter((f) => min > 0 && f.weak.length === 0 && (f.testedNetUsdc ?? 0) >= min);
    const keys = new Set(good.map((f) => `${f.pairKey}|${f.direction}`));
    for (const k of this.streak.keys()) if (!keys.has(k)) this.streak.delete(k);
    for (const [k, a] of this.alerted) if (now - a.at >= REALERT_MS) this.alerted.delete(k);
    for (const f of good) {
      const k = `${f.pairKey}|${f.direction}`;
      const n = (this.streak.get(k) ?? 0) + 1;
      this.streak.set(k, n);
      if (n < 2 || !this.opts.notify) continue;
      const last = this.alerted.get(k);
      const total = f.testedNetUsdc;
      if (last && total < 2 * last.total) continue;
      if (await this.opts.notify(formatFlip(f, now))) this.alerted.set(k, { at: now, total });
    }
  }
};

// src/adapters/olive/onchain.ts
import { Connection, PublicKey } from "@solana/web3.js";
var OLIVE_PROGRAM_ID = "ELfKgKXLdcnLaq3oHzJJHRCKUat9q2tJsxvr3NMbELbB";
var OLIVE_VOL_ORACLES = {
  SOL: "94Qdd6omWrybikFNvuREMTxFLaGL8L6MLzDukQJbBYjg",
  BTC: "7S4AU2vvBTSfXmaHdky1FpepPJttPp8FLZtPbsoLXkBG",
  ETH: "43ydXzwdaWmiAAPWAbQA2iAKjpPxqFXkw34Yxsw8YWZD",
  PAXG: "GrepgKevNmJqCvW2qPqHDqjsP92NCQakVsjA7nSTUm98",
  JUP: "GCuGWHCP2KeAgpdbc5sGPECPDLQ3RjEZF1xpwZxVEVwW",
  NVDAX: "7y1E7tDYJNrEPrsrLvnatppJsYDQLM4cKMDs8GrnDJBd",
  ZEC: "CXr4JBnZdMLqSkqycRMPMo6Pu2CDvLuem6PHETp3w6J6"
};
var VOL_ORACLE_MAX_AGE_SEC = 6 * 3600;
var OliveOnChainReader = class {
  conn;
  idlProbed = null;
  constructor(rpcUrl) {
    this.conn = new Connection(rpcUrl, {
      commitment: "confirmed",
      fetch: (input, init) => fetchWithTimeout(input, init)
    });
  }
  async getAccountInfo(address) {
    return this.conn.getAccountInfo(new PublicKey(address));
  }
  async programExists() {
    const info = await this.getAccountInfo(OLIVE_PROGRAM_ID);
    return info != null && info.executable;
  }
  /**
   * Anchor stores the IDL at PDA(["anchor:idl", programId], programId) with
   * layout: 8-byte discriminator + 32-byte authority + borsh Vec<u8> of the
   * IDL JSON (4-byte LE length + bytes). Verified absent for Olive today.
   */
  async probeIdl() {
    if (this.idlProbed) return this.idlProbed;
    const programId = new PublicKey(OLIVE_PROGRAM_ID);
    const [idlAddress] = PublicKey.findProgramAddressSync(
      [Buffer.from("anchor:idl"), programId.toBuffer()],
      programId
    );
    const result = { found: false, address: idlAddress.toBase58() };
    try {
      const info = await this.getAccountInfo(idlAddress.toBase58());
      if (info != null && info.data.length > 44) {
        result.dataLen = info.data.length;
        const len = info.data.readUInt32LE(8 + 32);
        if (len > 0 && 8 + 32 + 4 + len <= info.data.length) {
          const jsonBytes = info.data.subarray(8 + 32 + 4, 8 + 32 + 4 + len);
          result.idl = JSON.parse(jsonBytes.toString("utf8"));
          result.found = true;
        }
      }
    } catch {
    }
    this.idlProbed = result;
    return result;
  }
  /** A pool's demand surface; null when the account is missing or not the expected layout. */
  async readDemandSurface(pool) {
    const info = await this.getAccountInfo(demandSurfaceAddress(pool));
    if (info == null || info.owner.toBase58() !== OLIVE_PROGRAM_ID) return null;
    return decodeDemandSurface(Buffer.from(info.data), pool);
  }
  /** Decode the underlying custody's volatility-oracle account. */
  async readVolOracle(underlying) {
    const empty = {
      exists: false,
      ts: null,
      lastPrice: null,
      tauSec: null,
      minIntervalSec: null,
      seedVarRaw: null,
      fresh: false
    };
    const address = OLIVE_VOL_ORACLES[underlying.toUpperCase()];
    if (!address) return empty;
    const info = await this.getAccountInfo(address);
    if (info == null || info.data.length < 144) return empty;
    const b2 = info.data;
    const safe = (off) => {
      try {
        const v = Number(b2.readBigUInt64LE(off));
        return Number.isFinite(v) && v > 0 ? v : null;
      } catch {
        return null;
      }
    };
    const ts = safe(120);
    return {
      exists: true,
      ts,
      lastPrice: safe(128) != null ? safe(128) / 1e6 : null,
      tauSec: safe(104),
      minIntervalSec: safe(112),
      seedVarRaw: safe(136),
      fresh: ts != null && Date.now() / 1e3 - ts < VOL_ORACLE_MAX_AGE_SEC
    };
  }
  /**
   * Model vol: explicit override only for now — the on-chain variance is not
   * maintained while the keeper is inactive (see module doc). The `fresh`
   * oracle state is returned so callers can flag appropriately.
   */
  async readModelVol(underlying, override) {
    const oracle = await this.readVolOracle(underlying);
    if (typeof override === "number" && override > 0 && override < 10) {
      return { vol: override, source: "override", oracle };
    }
    if (!oracle.exists) return { vol: null, reason: "no_account", oracle };
    if (!oracle.fresh) return { vol: null, reason: "keeper_inactive", oracle };
    return { vol: null, reason: "no_override", oracle };
  }
};
var DEMAND_SURFACE_DISCRIMINATOR = "9fc6adb3550d639a";
var DEMAND_SURFACE_LEN = 7456;
var DEMAND_SIDE_LEN = 3680;
function demandSurfaceAddress(pool) {
  return PublicKey.findProgramAddressSync([Buffer.from("demand_surface"), new PublicKey(pool).toBuffer()], new PublicKey(OLIVE_PROGRAM_ID))[0].toBase58();
}
function decodeDemandSurface(data, pool) {
  if (data.length !== DEMAND_SURFACE_LEN || data.subarray(0, 8).toString("hex") !== DEMAND_SURFACE_DISCRIMINATOR) return null;
  if (pool != null && new PublicKey(data.subarray(8, 40)).toBase58() !== pool) return null;
  const u64 = (o) => Number(data.readBigUInt64LE(o));
  const side = (o) => {
    const pushes = [];
    for (let i = 0; i < 78; i++) pushes.push(u64(o + 112 + 8 * i) / 1e6);
    const dateLevels = [];
    for (let i = 0; i < 367; i++) dateLevels.push(u64(o + 736 + 8 * i) / 1e6);
    return {
      gridStrength: u64(o) / 1e6,
      dateStrength: u64(o + 8) / 1e6,
      depthUsd: u64(o + 16) / 1e6,
      halfLifeSeconds: u64(o + 24),
      fadeIndex: u64(o + 48) / 2 ** 32,
      lastFadeAt: Number(data.readBigInt64LE(o + 56)),
      enabled: data[o + 104] === 1,
      pushes,
      dateLevels,
      dateToday: u64(o + 3672)
    };
  };
  return { calls: side(48), puts: side(48 + DEMAND_SIDE_LEN) };
}
var PYTH_FEED_IDS = {
  SOL: "0xef0d8b6fda2cecc473066a8db5f54548ddadacfcce5222504b2ed18aa2f5bbb1",
  BTC: "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  ETH: "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace"
};
var HERMES_BASES = ["https://hermes.pyth.network", "https://pyth.dourolabs.app"];
async function getPythSpot(symbol) {
  const feedId = PYTH_FEED_IDS[symbol.toUpperCase()];
  if (!feedId) return null;
  for (const base of HERMES_BASES) {
    try {
      const res = await fetchWithTimeout(`${base}/v2/updates/price/latest?ids[]=${feedId}`);
      if (!res.ok) continue;
      const json = await res.json();
      const p = json.parsed?.[0]?.price;
      if (!p || typeof p.price === "undefined" || typeof p.expo === "undefined") continue;
      const spot = Number(p.price) * Math.pow(10, p.expo);
      if (Number.isFinite(spot) && spot > 0) return spot;
    } catch {
    }
  }
  return null;
}

// src/adapters/olive/rest.ts
var OliveRestClient = class {
  constructor(base, apiKey) {
    this.base = base;
    this.apiKey = apiKey;
  }
  base;
  apiKey;
  async request(path) {
    const res = await fetchWithTimeout(`${this.base}${path}`, {
      headers: {
        "X-API-Key": this.apiKey,
        "X-Request-ID": crypto.randomUUID(),
        Accept: "application/json"
      }
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Olive REST ${path}: non-JSON response (${res.status})`);
    }
    if (!res.ok) {
      const message = json?.message ?? text.slice(0, 200);
      throw new Error(`Olive REST ${path}: ${res.status} ${message}`);
    }
    return json;
  }
  health() {
    return this.request("/health");
  }
  status() {
    return this.request("/status");
  }
  pools() {
    return this.request("/pools");
  }
  get(path) {
    return this.request(path);
  }
};

// src/adapters/olive/synth.ts
function synthInstrumentId(underlying, expiryDate, strike, kind) {
  return `OLIVE-SYNTH-${underlying}-${expiryDate}-${strike}-${kind === "call" ? "C" : "P"}`;
}
function buildSyntheticAmmQuote(inputs) {
  const { underlying, strike, expiryTs, kind, spot, vol, tokenRateApr, usdcRateApr, now } = inputs;
  const tau = yearsBetween(now, expiryTs);
  const r = kind === "call" ? tokenRateApr : -usdcRateApr;
  const forward = spot * Math.exp(r * tau);
  const discountFactor = kind === "call" ? Math.exp(-tokenRateApr * tau) : Math.exp(usdcRateApr * tau);
  const mark = bsPrice({ forward, strike, tauYears: tau, vol, discountFactor, kind });
  const expiryDate = new Date(expiryTs).toISOString().slice(0, 10).replace(/-/g, "");
  return {
    venue: "olive",
    instrumentId: synthInstrumentId(underlying, expiryDate, strike, kind),
    ts: now,
    bid: null,
    bidSize: null,
    ask: null,
    askSize: null,
    mark,
    indexPrice: spot,
    iv: vol,
    ivSource: "model",
    forward,
    discountFactor,
    source: "olive:synthetic-amm"
  };
}

// src/adapters/olive/index.ts
var STATE_CACHE_TTL_MS = 1e4;
var SURFACE_CACHE_TTL_MS = 15e3;
var SURFACE_MAX_AGE_MS = 12e4;
var MARKET_FILE_CACHE_TTL_MS = 1e4;
var LAST_LIVE_VOL_MAX_AGE_MS = 15 * 6e4;
function pickModelVol(fileVol, lastLive, fallback, now) {
  if (fileVol != null) return { vol: fileVol, caveat: "model_vol_live" };
  if (lastLive && now - lastLive.ts <= LAST_LIVE_VOL_MAX_AGE_MS) return { vol: lastLive.vol, caveat: "model_vol_last_live" };
  if (fallback && "vol" in fallback && fallback.vol != null) return { vol: fallback.vol, caveat: "model_vol_manual_override" };
  if (fallback && "reason" in fallback) return { vol: null, caveat: `model_vol_unavailable_${fallback.reason}` };
  return { vol: null, caveat: "model_vol_unavailable_oracle_error" };
}
var OliveAdapter = class {
  venue = "olive";
  rest;
  onchain;
  restHealth;
  onchainHealth;
  opts;
  stateCache = /* @__PURE__ */ new Map();
  restPing = null;
  marketFileCache = /* @__PURE__ */ new Map();
  /** Underlyings whose last fetched market file was frozen (asOf too old). */
  staleMarketFiles = /* @__PURE__ */ new Set();
  lastDetail = null;
  lastLiveVol = /* @__PURE__ */ new Map();
  /** True when at least one underlying's vol comes from the live market file. */
  volLive = false;
  surfaceCache = /* @__PURE__ */ new Map();
  /** A pool's demand surface (row 99), 15s-cached; `ok` false when no read succeeded within SURFACE_MAX_AGE_MS. */
  async getDemandSurface(pool) {
    const now = Date.now();
    const cached = this.surfaceCache.get(pool);
    if (cached && now - cached.ts < SURFACE_CACHE_TTL_MS) return { ok: cached.okTs != null && now - cached.okTs <= SURFACE_MAX_AGE_MS, surface: cached.surface };
    try {
      const surface = await this.onchain.readDemandSurface(pool);
      this.surfaceCache.set(pool, { ts: now, okTs: now, surface });
      return { ok: true, surface };
    } catch {
      const okTs = cached?.okTs ?? null;
      this.surfaceCache.set(pool, { ts: now, okTs, surface: cached?.surface ?? null });
      return { ok: okTs != null && now - okTs <= SURFACE_MAX_AGE_MS, surface: cached?.surface ?? null };
    }
  }
  /** Surface + its depth basis for a market file (spot: the price held coin is valued at). */
  surfaceState(file, ds, spot) {
    const heldUsd = file.underlyingOwned != null && file.usdcOwnedUsd != null && spot != null ? { calls: file.underlyingOwned * spot, puts: file.usdcOwnedUsd } : null;
    return { status: ds.ok ? "live" : "unavailable", surface: ds.ok ? ds.surface : null, heldUsd };
  }
  /** Live market-state file (their frontend's own source), 10s-cached. */
  async getMarketFile(underlying) {
    const cached = this.marketFileCache.get(underlying);
    if (cached && Date.now() - cached.ts < MARKET_FILE_CACHE_TTL_MS) return cached.data;
    const fetched = await fetchOliveMarketFile(OLIVE_MARKET_FILE_BASE, this.oliveSymbol(underlying), 8e3, this.opts.curveShape ?? "linear").catch(() => null);
    const stale = fetched != null && !isMarketFileFresh(fetched, Date.now());
    if (stale) this.staleMarketFiles.add(underlying);
    else this.staleMarketFiles.delete(underlying);
    const data = stale ? null : fetched;
    this.marketFileCache.set(underlying, { ts: Date.now(), data });
    if (data) this.volLive = true;
    return data;
  }
  /** Live pool available-liquidity proxy from the market file (USD), or null. */
  async getPoolLiquidityUsd(underlying) {
    const data = await this.getMarketFile(underlying).catch(() => null);
    return data?.liquidityUsd ?? null;
  }
  /** Synchronous variant over the 10s cache — no fetch. */
  getCachedLiquidity(underlying) {
    const cached = this.marketFileCache.get(underlying.toUpperCase());
    return cached?.ts && Date.now() - cached.ts < 6e4 ? cached?.data?.liquidityUsd ?? null : null;
  }
  /**
   * Live per-custody capacity over the 10s cache — no fetch. Calls are capped
   * by free underlying custody (units), puts by free USDC (÷ strike). `owned`
   * values enable post-execution utilization math (fills move the borrow
   * rate — the curve is convex near 100%). Null when the market file is
   * stale or omits the custody snapshot.
   */
  getCachedCapacity(underlying) {
    const cached = this.marketFileCache.get(underlying.toUpperCase());
    if (!cached?.ts || Date.now() - cached.ts > 6e4) return null;
    const d = cached.data;
    if (!d || d.underlyingFree == null && d.usdcFreeUsd == null) return null;
    return {
      underlyingFree: d.underlyingFree,
      usdcFreeUsd: d.usdcFreeUsd,
      underlyingOwned: d.underlyingOwned,
      usdcOwnedUsd: d.usdcOwnedUsd,
      tokenCurve: d.curves?.token ?? null,
      usdcCurve: d.curves?.usdc ?? null,
      tokenFixedRate: d.fixedRate?.token ?? null,
      usdcFixedRate: d.fixedRate?.usdc ?? null,
      curveShape: d.curveShape,
      demandSurface: this.getCachedState(underlying)?.oliveDemandSurface ?? null
    };
  }
  isVolLive() {
    return this.volLive;
  }
  /** Realtime socket status for health reporting (null when disabled). */
  getRealtimeHealth() {
    return this.opts.realtime?.healthSummary() ?? null;
  }
  /** Subscribe to realtime spot ticks — returns an unsubscribe fn. */
  onSpot(cb) {
    const client = this.opts.realtime;
    if (!client) return () => void 0;
    client.on("spot", cb);
    return () => client.off("spot", cb);
  }
  /** Per-custody fixed rates for an asset (fallback: the global pair). */
  /** Olive's own market symbol for an underlying (feeds, oracles and files are keyed by it). */
  oliveSymbol(underlying) {
    const u = underlying.toUpperCase();
    return this.opts.symbolMap?.[u] ?? u;
  }
  ratesFor(underlying) {
    const u = underlying.toUpperCase();
    const o = this.opts.rateOverrides[u];
    if (o) return { tokenApr: o.token, usdcApr: o.usdc };
    return { tokenApr: this.opts.tokenRateApr, usdcApr: this.opts.usdcRateApr };
  }
  constructor(opts) {
    this.opts = opts;
    this.rest = opts.mode === "onchain" ? null : new OliveRestClient(opts.apiBase, opts.apiKey);
    this.onchain = new OliveOnChainReader(opts.rpcUrl);
    this.restHealth = new HealthTracker("olive", "olive:rest", opts.staleMs);
    this.onchainHealth = new HealthTracker("olive", "olive:onchain", opts.staleMs * 3);
  }
  /** No discrete chain (AMM continuum) until REST market routes are discovered. */
  async getInstruments(_underlying) {
    return [];
  }
  async getTickers(_underlying, _expiryDate) {
    return [];
  }
  async getTicker(_instrumentId) {
    return null;
  }
  /**
   * Spot (Pyth → on-chain oracle lastPrice) + model vol. The on-chain
   * volatility keeper is inactive since Olive's 2026-09-19 redeploy, so model
   * vol currently comes only from an explicit OLIVE_VOL_OVERRIDES entry; the
   * state carries that as a caveat so the UI can explain it. REST is probed
   * for health/indexer status only — no market-data routes documented yet
   * (DATA_SOURCES.md §2a).
   */
  async getMarketState(underlying) {
    const cached = this.stateCache.get(underlying);
    const rtTick = this.opts.realtime?.getSpot(underlying.toUpperCase()) ?? null;
    const movedSinceCache = cached && rtTick && cached.state.spot != null ? Math.abs(rtTick.price - cached.state.spot) / cached.state.spot > 5e-4 : false;
    if (cached && !movedSinceCache && Date.now() - cached.ts < STATE_CACHE_TTL_MS) return cached.state;
    const caveats = [];
    if (this.rest) {
      if (!this.restPing || Date.now() - this.restPing.ts >= STATE_CACHE_TTL_MS) {
        const rest = this.rest;
        this.restPing = {
          ts: Date.now(),
          ok: rest.health().then(
            () => (this.restHealth.ok(), true),
            (e) => (this.restHealth.fail(e), false)
          )
        };
      }
      if (!await this.restPing.ok) caveats.push("rest_unreachable");
    }
    const u = underlying.toUpperCase();
    const file = await this.getMarketFile(u).catch(() => null);
    if (this.staleMarketFiles.has(u)) caveats.push("market_file_stale");
    const [pythSpot, volResult] = await Promise.all([
      file?.spot != null ? Promise.resolve(null) : getPythSpot(this.oliveSymbol(u)).catch(() => null),
      file?.vol != null ? Promise.resolve(null) : this.onchain.readModelVol(this.oliveSymbol(u), this.opts.volOverrides[u]).catch(() => null)
    ]);
    const oracle = volResult?.oracle;
    const rt = this.opts.realtime?.getSpot(this.oliveSymbol(u));
    let spot = rt?.price ?? file?.spot ?? pythSpot;
    if (rt) caveats.push("spot_realtime_socket");
    if (spot == null && oracle?.lastPrice != null) {
      spot = oracle.lastPrice;
      caveats.push(oracle.fresh ? "spot_from_onchain_oracle" : "spot_from_stale_onchain_oracle");
    }
    if (file?.vol != null) this.lastLiveVol.set(u, { vol: file.vol, ts: Date.now() });
    const picked = pickModelVol(file?.vol, this.lastLiveVol.get(u), volResult, Date.now());
    const vol = picked.vol;
    caveats.push(picked.caveat);
    if (file) this.onchainHealth.ok();
    else if (volResult != null) this.onchainHealth.ok();
    else this.onchainHealth.fail(new Error("market file + on-chain read failed"));
    const liveRates = file?.rates ?? null;
    if (liveRates) caveats.push("rates_live");
    const withOwned = (side, owned) => side && owned != null && owned > 0 ? { ...side, owned } : null;
    const oliveFixedRate = liveRates && file ? { token: withOwned(file.fixedRate?.token, file.underlyingOwned), usdc: withOwned(file.fixedRate?.usdc, file.usdcOwnedUsd) } : null;
    if (oliveFixedRate?.token || oliveFixedRate?.usdc) caveats.push("fixed_rate_premium_live");
    let oliveDemandSurface = null;
    if (file?.poolAddress) {
      oliveDemandSurface = this.surfaceState(file, await this.getDemandSurface(file.poolAddress), spot ?? null);
      caveats.push(oliveDemandSurface.status === "live" ? "demand_surface_live" : "demand_surface_unavailable");
    }
    const state = {
      venue: "olive",
      underlying: u,
      spot,
      modelVol: vol,
      tokenRateApr: liveRates?.tokenApr ?? this.ratesFor(u).tokenApr,
      usdcRateApr: liveRates?.usdcApr ?? this.ratesFor(u).usdcApr,
      oliveFixedRate,
      oliveDemandSurface,
      ts: Date.now(),
      source: file ? "olive:market-file(live)" : this.rest ? "olive:rest-health+onchain" : "olive:onchain",
      caveats
    };
    {
      const { tokenApr, usdcApr } = this.ratesFor(u);
      if (!liveRates && tokenApr === 0 && usdcApr === 0) state.caveats?.push("rates_unknown_priced_flat");
    }
    this.stateCache.set(underlying, { ts: Date.now(), state });
    const unlisted = file == null && volResult != null && volResult.vol == null && volResult.reason === "no_account";
    if (!unlisted) this.lastDetail = caveats.join(", ") || null;
    return state;
  }
  /** Flat vol "surface" — honest representation of Olive's single per-asset σ. */
  async getIVSurface(underlying) {
    const state = await this.getMarketState(underlying);
    if (!state?.spot || state.modelVol == null) return [];
    const points = [];
    for (let i = 0; i <= 20; i++) {
      const strike = state.spot * (0.65 + 0.7 * i / 20);
      points.push({
        venue: "olive",
        underlying,
        expiryTs: 0,
        strike: Math.round(strike * 100) / 100,
        iv: state.modelVol,
        forward: state.spot,
        source: "olive:model-vol"
      });
    }
    return points;
  }
  getCachedState(underlying) {
    const cached = this.stateCache.get(underlying);
    if (!cached || Date.now() - cached.ts > this.opts.staleMs) return null;
    return cached.state;
  }
  /** Rates for pricing: the state's rates (live borrow-curve when the market
   * file is reachable — getMarketState resolves them) with the config pins
   * as the fallback. */
  pricingRates(underlying, state) {
    if (state?.tokenRateApr != null && state?.usdcRateApr != null) {
      return { tokenApr: state.tokenRateApr, usdcApr: state.usdcRateApr };
    }
    return this.ratesFor(underlying);
  }
  /**
   * Zero-size fixed rates for a tenor: the variable rates plus each side's
   * fixed-rate premium at that tenor (docs interest-rates; DATA_SOURCES row 78).
   * Without live fixed-rate state, the variable rates alone (the prior model).
   */
  tenorRates(underlying, state, tauYears) {
    const base = this.pricingRates(underlying, state);
    const fr = state?.oliveFixedRate;
    if (!fr) return base;
    const tSeconds = tauYears * 365 * 86400;
    return {
      tokenApr: base.tokenApr + (fr.token ? fixedRatePremiumBps(fr.token, fr.token.owned, tSeconds) / 1e4 : 0),
      usdcApr: base.usdcApr + (fr.usdc ? fixedRatePremiumBps(fr.usdc, fr.usdc.owned, tSeconds) / 1e4 : 0)
    };
  }
  /** Live quotable strike band for an expiry, or null when unbounded. */
  getBounds(underlying, expiryTs, now = Date.now()) {
    if (this.opts.strikeBoundSigmas <= 0) return null;
    const state = this.getCachedState(underlying);
    if (!state?.spot || state.modelVol == null) return null;
    const tau = yearsBetween(now, expiryTs);
    return oliveStrikeBounds(state.spot, state.modelVol, tau, this.tenorRates(underlying, state, tau), this.opts.strikeBoundSigmas);
  }
  /** Deterministic AMM quote at an arbitrary grid point. */
  getAmmQuote(underlying, strike, expiryTs, kind, now = Date.now(), stateOverride) {
    const state = stateOverride ?? this.getCachedState(underlying);
    if (!state || state.spot == null) return { rejected: "no_market_state" };
    if (state.modelVol == null) return { rejected: "no_vol" };
    const tau = yearsBetween(now, expiryTs);
    if (tau * 365 > this.opts.oliveMaxTenorDays) return { rejected: "beyond_max_tenor" };
    const rates = this.tenorRates(underlying, state, tau);
    if (this.opts.strikeBoundSigmas > 0) {
      const bounds = oliveStrikeBounds(state.spot, state.modelVol, tau, rates, this.opts.strikeBoundSigmas);
      if (strike < bounds.lower || strike > bounds.upper) {
        return { rejected: "strike_out_of_olive_bounds" };
      }
    }
    const ds = state.oliveDemandSurface;
    const side = ds?.surface ? kind === "call" ? ds.surface.calls : ds.surface.puts : null;
    const heldUsd = ds?.heldUsd ? kind === "call" ? ds.heldUsd.calls : ds.heldUsd.puts : null;
    const unknown = ds?.status === "unavailable" || side != null && heldUsd == null;
    const markup = side && heldUsd != null ? oliveSurfaceMarkup(side, { isCall: kind === "call", strike, spot: state.spot, vol: state.modelVol, expiresAtSec: expiryTs / 1e3, heldUsd }, now / 1e3) : 0;
    const quote = buildSyntheticAmmQuote({
      underlying,
      strike,
      expiryTs,
      kind,
      spot: state.spot,
      vol: state.modelVol * (1 + markup),
      tokenRateApr: rates.tokenApr,
      usdcRateApr: rates.usdcApr,
      now
    });
    if (markup > 0) quote.oliveSurfaceMarkup = markup;
    if (unknown) quote.flags = [...quote.flags ?? [], "demand_surface_unknown"];
    return { quote };
  }
  getHealth() {
    const rest = this.restHealth.snapshot();
    const onchain = this.onchainHealth.snapshot();
    if (this.opts.mode === "onchain") return this.decorate(onchain);
    if (this.rest == null) return this.decorate(onchain);
    const status = onchain.status === "ok" && this.lastDetail?.includes("model_vol_unavailable") ? "stale" : onchain.status === "ok" ? "ok" : onchain.status === "unknown" ? rest.status : onchain.status;
    return {
      venue: "olive",
      source: "olive:onchain(+rest)",
      status,
      lastSuccessTs: onchain.lastSuccessTs ?? rest.lastSuccessTs,
      lastError: onchain.lastError ?? rest.lastError,
      detail: `onchain:${onchain.status} rest:${rest.status}${this.lastDetail ? ` \u2014 ${this.lastDetail}` : ""}`
    };
  }
  decorate(h) {
    return { ...h, detail: this.lastDetail ?? h.detail };
  }
  getDetailedHealth() {
    return { rest: this.restHealth.snapshot(), onchain: this.onchainHealth.snapshot() };
  }
};

// src/adapters/olive/realtime.ts
import { EventEmitter } from "node:events";
import WebSocket from "ws";
var OLIVE_REALTIME_URL = "wss://olive.exchange/socket.io/?EIO=4&transport=websocket";
function parseEngineFrame(msg) {
  if (msg === "2") return { kind: "ping" };
  if (msg === "3") return { kind: "pong" };
  if (msg.startsWith("0")) return { kind: "open" };
  if (msg.startsWith("40")) return { kind: "connected" };
  if (msg.startsWith("44")) return { kind: "connect_error", data: msg.slice(2) };
  if (msg.startsWith("42")) {
    try {
      const [event, payload] = JSON.parse(msg.slice(2));
      if (typeof event === "string") return { kind: "event", event, payload };
    } catch {
    }
  }
  return { kind: "other", raw: msg.slice(0, 60) };
}
function mapTickerSnapshot(payload, recvMs) {
  if (!Array.isArray(payload)) return [];
  const ticks = [];
  for (const item of payload) {
    if (typeof item !== "object" || item === null) continue;
    const { symbol, price, publishTime } = item;
    if (typeof symbol !== "string" || typeof price !== "number" || !Number.isFinite(price)) continue;
    const asset = symbol.split("/")[0]?.toUpperCase();
    if (!asset || asset === "USDC" || asset === "USD") continue;
    const publishMs = typeof publishTime === "number" && Number.isFinite(publishTime) ? Math.round(publishTime * 1e3) : recvMs;
    ticks.push({ asset, price, publishMs, recvMs });
  }
  return ticks;
}
var OliveRealtimeClient = class extends EventEmitter {
  url;
  maxSpotAgeMs;
  staleReconnectMs;
  connectTimeoutMs;
  backoffBaseMs;
  backoffMaxMs;
  socketFactory;
  now;
  log;
  socket = null;
  statusValue = "stopped";
  reconnectTimer = null;
  watchdogTimer = null;
  backoffAttempt = 0;
  lastFrameMs = null;
  lastTickerMs = null;
  connectStartedMs = null;
  liveSinceMs = null;
  startedMs = null;
  statusSinceMs;
  lastError = null;
  attempts = 0;
  lastServerInfo = null;
  spots = /* @__PURE__ */ new Map();
  constructor(opts = {}) {
    super();
    this.url = opts.url ?? OLIVE_REALTIME_URL;
    this.maxSpotAgeMs = opts.maxSpotAgeMs ?? 1e4;
    this.staleReconnectMs = opts.staleReconnectMs ?? 2e4;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 15e3;
    this.backoffBaseMs = opts.backoffBaseMs ?? 1e3;
    this.backoffMaxMs = opts.backoffMaxMs ?? 6e4;
    this.socketFactory = opts.socketFactory ?? ((url) => new WebSocket(url, { handshakeTimeout: 1e4 }));
    this.now = opts.now ?? (() => Date.now());
    this.statusSinceMs = this.now();
    this.log = opts.log ?? ((m) => console.log(`[olive-realtime] ${m}`));
  }
  get status() {
    return this.statusValue;
  }
  get lastFrameAgeMs() {
    return this.lastFrameMs == null ? null : this.now() - this.lastFrameMs;
  }
  /** Freshest spot for an asset, or null when absent/older than maxSpotAgeMs. */
  getSpot(asset) {
    const t = this.spots.get(asset.toUpperCase());
    if (!t) return null;
    const ageMs = this.now() - t.recvMs;
    if (ageMs > this.maxSpotAgeMs) return null;
    return { asset: asset.toUpperCase(), ...t, ageMs };
  }
  healthSummary() {
    const now = this.now();
    return {
      status: this.statusValue,
      statusSinceMs: this.statusSinceMs,
      lastFrameAgeMs: this.lastFrameAgeMs,
      lastTickerAgeMs: this.lastTickerMs == null ? null : now - this.lastTickerMs,
      tickerSilenceMs: this.startedMs == null ? null : now - (this.lastTickerMs ?? this.startedMs),
      attempts: this.attempts,
      lastError: this.lastError,
      assets: [...this.spots.keys()].sort()
    };
  }
  start() {
    if (this.socket || this.statusValue === "live" || this.statusValue === "connecting") return;
    this.startedMs = this.now();
    this.connect();
    this.watchdogTimer = setInterval(() => this.supervise(), 5e3);
    if (typeof this.watchdogTimer.unref === "function") this.watchdogTimer.unref();
  }
  stop() {
    this.setStatus("stopped");
    this.teardownSocket();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
    this.startedMs = null;
    this.spots.clear();
  }
  supervise() {
    if (this.statusValue === "stopped" || this.reconnectTimer) return;
    const now = this.now();
    if (!this.socket) {
      this.scheduleReconnect();
      return;
    }
    if (this.statusValue === "live") {
      const since = this.lastTickerMs ?? this.liveSinceMs ?? now;
      if (now - since > this.staleReconnectMs) {
        this.recycle(`no ticker for ${Math.round((now - since) / 1e3)}s`);
      }
      return;
    }
    if (this.connectStartedMs != null && now - this.connectStartedMs > this.connectTimeoutMs) {
      this.recycle(`connect attempt not live after ${Math.round((now - this.connectStartedMs) / 1e3)}s`);
    }
  }
  recycle(reason) {
    this.lastError = reason;
    this.log(`${reason} \u2014 forcing reconnect`);
    this.teardownSocket();
    this.scheduleReconnect();
  }
  connect() {
    this.setStatus(this.backoffAttempt > 0 ? "reconnecting" : "connecting");
    this.attempts += 1;
    this.connectStartedMs = this.now();
    let socket;
    try {
      socket = this.socketFactory(this.url);
    } catch (e) {
      this.lastError = `socket create failed: ${e.message}`;
      this.log(this.lastError);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.on("open", () => {
      if (this.socket === socket) socket.send('40{"realtimeVersion":2}');
    });
    socket.on("message", (data) => {
      if (this.socket === socket) this.onFrame(socket, String(data));
    });
    socket.on("close", () => {
      if (this.socket === socket) this.onClose();
    });
    socket.on("error", (err) => {
      if (this.socket !== socket) return;
      this.lastError = `socket error: ${err.message}`;
      this.log(this.lastError);
    });
  }
  onFrame(socket, msg) {
    const frame = parseEngineFrame(msg);
    switch (frame.kind) {
      case "open":
        break;
      case "ping":
        socket.send("3");
        this.touch();
        break;
      case "connected":
        socket.send('42["subscribe_ticker",{}]');
        this.touch();
        break;
      case "connect_error":
        this.recycle(`connect error: ${frame.data.slice(0, 120)}`);
        break;
      case "event":
        this.touch();
        this.onEvent(frame.event, frame.payload);
        break;
      default:
        break;
    }
  }
  onEvent(event, payload) {
    if (event === "tickerPriceSnapshot") {
      const recvMs = this.now();
      this.lastTickerMs = recvMs;
      this.goLive();
      for (const tick of mapTickerSnapshot(payload, recvMs)) {
        const prev = this.spots.get(tick.asset);
        this.spots.set(tick.asset, { price: tick.price, publishMs: tick.publishMs, recvMs: tick.recvMs });
        if (!prev || prev.price !== tick.price) {
          this.emit("spot", { asset: tick.asset, price: tick.price, prevPrice: prev?.price ?? null });
        }
      }
      return;
    }
    if (event === "connected") {
      this.lastServerInfo = payload;
      this.goLive();
      return;
    }
    if (event === "realtime_upgrade_required" || event === "subscription_error") {
      this.lastError = `server rejected: ${event} ${JSON.stringify(payload).slice(0, 120)}`;
      this.log(this.lastError);
      return;
    }
    if (!this.seenEvents.has(event)) {
      this.seenEvents.add(event);
      this.log(`unhandled event "${event}"`);
    }
  }
  seenEvents = /* @__PURE__ */ new Set();
  /** Any frame — pings included — proves the socket is up, not subscribed. */
  touch() {
    this.lastFrameMs = this.now();
  }
  /** Live only on the explicit `connected` event or an actual ticker. */
  goLive() {
    if (this.statusValue === "live" || this.statusValue === "stopped") return;
    this.backoffAttempt = 0;
    this.liveSinceMs = this.now();
    this.lastError = null;
    this.setStatus("live");
  }
  onClose() {
    if (this.statusValue === "stopped") return;
    this.teardownSocket();
    this.scheduleReconnect();
  }
  teardownSocket() {
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    try {
      if (socket.terminate) socket.terminate();
      else socket.close();
    } catch {
    }
  }
  scheduleReconnect() {
    if (this.statusValue === "stopped" || this.reconnectTimer) return;
    const delay = Math.min(this.backoffBaseMs * 2 ** this.backoffAttempt, this.backoffMaxMs);
    this.backoffAttempt = Math.min(this.backoffAttempt + 1, 10);
    this.setStatus("reconnecting");
    this.log(`reconnecting in ${delay}ms (attempt ${this.backoffAttempt})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.statusValue !== "stopped") this.connect();
    }, delay);
    if (typeof this.reconnectTimer.unref === "function") this.reconnectTimer.unref();
  }
  setStatus(s) {
    if (this.statusValue === s) return;
    this.statusValue = s;
    this.statusSinceMs = this.now();
    this.emit("status", s);
  }
};

// src/storage/sqlite.ts
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
var EPISODE_COLUMNS = `id, pair_key, underlying, buy_venue, sell_venue, tier, start_ts, end_ts,
  peak_honest_usdc, peak_quoted_usdc, peak_size, cycles`;
var EPISODE_BATCH_FIRST_SQL = `SELECT ${EPISODE_COLUMNS} FROM episodes INDEXED BY idx_episodes_start_end
  WHERE end_ts >= ? ORDER BY start_ts, end_ts, id LIMIT ?`;
var EPISODE_BATCH_AFTER_SQL = `SELECT ${EPISODE_COLUMNS} FROM episodes INDEXED BY idx_episodes_start_end
  WHERE end_ts >= ? AND (start_ts, end_ts, id) > (?, ?, ?) ORDER BY start_ts, end_ts, id LIMIT ?`;
var SqliteStorage = class {
  db;
  insertSignal;
  upsertHealthStmt;
  constructor(dbPath) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA wal_autocheckpoint = 512;");
    this.db.exec("PRAGMA journal_size_limit = 33554432;");
    this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    const converted = this.db.prepare("PRAGMA auto_vacuum").get().auto_vacuum === 2;
    this.db.exec("DROP TABLE IF EXISTS observations;");
    this.migrate();
    if (!converted) {
      const t0 = Date.now();
      this.db.exec("VACUUM;");
      console.log(`[storage] one-time VACUUM (auto_vacuum conversion) took ${((Date.now() - t0) / 1e3).toFixed(1)}s`);
    }
    this.upsertHealthStmt = this.db.prepare(
      `INSERT INTO venue_health (source, last_success_ts, last_error)
       VALUES (?, ?, ?)
       ON CONFLICT(source) DO UPDATE SET last_success_ts = excluded.last_success_ts, last_error = excluded.last_error`
    );
    this.insertSignal = this.db.prepare(
      `INSERT OR REPLACE INTO signals
        (ts, pair_key, underlying, spread_vols, spread_bps, derive_iv, olive_iv, edge_usdc,
         net_usdc, total_net_usdc, roi_apy_pct, max_size, costs_usdc, score,
         is_opportunity, is_profitable, flags, ivs_json, buy_venue, sell_venue)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
  }
  /** Additive column migration for DBs created before the profit-estimate fields. */
  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS signals (
        ts INTEGER NOT NULL,
        pair_key TEXT NOT NULL,
        underlying TEXT NOT NULL,
        spread_vols REAL, spread_bps REAL, derive_iv REAL, olive_iv REAL,
        edge_usdc REAL, net_usdc REAL, total_net_usdc REAL, roi_apy_pct REAL,
        max_size REAL, costs_usdc REAL, score REAL,
        is_opportunity INTEGER NOT NULL, is_profitable INTEGER NOT NULL DEFAULT 0, flags TEXT NOT NULL,
        PRIMARY KEY (ts, pair_key)
      );
      CREATE INDEX IF NOT EXISTS idx_sig_pair ON signals(pair_key, ts);
      CREATE TABLE IF NOT EXISTS venue_health (
        source TEXT PRIMARY KEY,
        last_success_ts INTEGER, last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS episodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pair_key TEXT NOT NULL, underlying TEXT NOT NULL,
        buy_venue TEXT NOT NULL, sell_venue TEXT NOT NULL, tier TEXT NOT NULL,
        start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL,
        peak_honest_usdc REAL NOT NULL, peak_quoted_usdc REAL NOT NULL, peak_size REAL,
        cycles INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_episodes_end ON episodes(end_ts);
      -- Batched reads in start order (readEpisodeBatch): (start_ts, end_ts, id) is the cursor, and the
      -- index carries end_ts so the window filter never touches table rows it will discard.
      CREATE INDEX IF NOT EXISTS idx_episodes_start_end ON episodes(start_ts, end_ts);
    `);
    const columns = [
      ["costs_usdc", "REAL"],
      ["score", "REAL"],
      ["net_usdc", "REAL"],
      ["total_net_usdc", "REAL"],
      ["roi_apy_pct", "REAL"],
      ["max_size", "REAL"],
      ["is_profitable", "INTEGER"],
      ["ivs_json", "TEXT"],
      ["buy_venue", "TEXT"],
      ["sell_venue", "TEXT"]
    ];
    for (const [name, type] of columns) {
      try {
        this.db.exec(`ALTER TABLE signals ADD COLUMN ${name} ${type}`);
      } catch {
      }
    }
  }
  recordSignals(rows) {
    if (rows.length === 0) return;
    this.db.exec("BEGIN");
    try {
      for (const r of rows) {
        this.insertSignal.run(
          r.ts,
          r.pairKey,
          r.underlying,
          r.spreadVols,
          r.spreadBps,
          r.deriveIv,
          r.oliveIv,
          r.edgeUsdc,
          r.netAfterCapitalUsdc,
          r.totalNetUsdc,
          r.roiApyPct,
          r.maxSize,
          r.costsUsdc,
          r.score,
          r.isOpportunity ? 1 : 0,
          r.isProfitable ? 1 : 0,
          r.flags,
          JSON.stringify(r.ivs),
          r.buyVenue,
          r.sellVenue
        );
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  upsertHealth(rows) {
    if (rows.length === 0) return;
    this.db.exec("BEGIN");
    try {
      for (const h of rows) this.upsertHealthStmt.run(h.source, h.lastSuccessTs, h.lastError);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  getSpreadHistory(pairKey, sinceTs) {
    const rows = this.db.prepare(
      `SELECT ts, spread_vols, derive_iv, olive_iv, ivs_json, buy_venue, sell_venue FROM signals
         WHERE pair_key = ? AND ts >= ? ORDER BY ts ASC`
    ).all(pairKey, sinceTs);
    return rows.map((r) => ({
      ts: r.ts,
      spreadVols: r.spread_vols,
      deriveIv: r.derive_iv,
      oliveIv: r.olive_iv,
      ivs: r.ivs_json ? JSON.parse(r.ivs_json) : { derive: r.derive_iv, olive: r.olive_iv },
      buyVenue: r.buy_venue,
      sellVenue: r.sell_venue
    }));
  }
  /** Row count of the signals table. COUNT(*) scans the whole table (3.5M rows, 5.4 s cold on the VPS):
   * tests and scripts only, never a request path. */
  countSignals() {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM signals").get();
    return row.n;
  }
  recordEpisodes(rows) {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO episodes (pair_key, underlying, buy_venue, sell_venue, tier, start_ts, end_ts,
         peak_honest_usdc, peak_quoted_usdc, peak_size, cycles)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    this.db.exec("BEGIN");
    try {
      for (const e of rows) {
        stmt.run(
          e.pairKey,
          e.underlying,
          e.buyVenue,
          e.sellVenue,
          e.tier,
          e.startTs,
          e.endTs,
          e.peakHonestUsdc,
          e.peakQuotedUsdc,
          e.peakSize,
          e.cycles
        );
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  /** Materializes every match: for small windows and tests only. The API reads in batches. */
  getEpisodes(sinceTs) {
    const out = [];
    let cursor = null;
    do {
      const batch = this.readEpisodeBatch(sinceTs, cursor, 1e4);
      out.push(...batch.rows);
      cursor = batch.next;
    } while (cursor);
    return out;
  }
  lastEpisodeByUnderlying(sinceTs) {
    return this.db.prepare("SELECT underlying, MAX(end_ts) AS lastTs FROM episodes INDEXED BY idx_episodes_end WHERE end_ts >= ? GROUP BY underlying").all(sinceTs);
  }
  readEpisodeBatch(sinceTs, after, limit) {
    const stmt = this.db.prepare(after ? EPISODE_BATCH_AFTER_SQL : EPISODE_BATCH_FIRST_SQL);
    const rows = after ? stmt.all(sinceTs, after.startTs, after.endTs, after.id, limit) : stmt.all(sinceTs, limit);
    const records = rows.map((r) => ({
      pairKey: r.pair_key,
      underlying: r.underlying,
      buyVenue: r.buy_venue,
      sellVenue: r.sell_venue,
      tier: r.tier,
      startTs: r.start_ts,
      endTs: r.end_ts,
      peakHonestUsdc: r.peak_honest_usdc,
      peakQuotedUsdc: r.peak_quoted_usdc,
      peakSize: r.peak_size ?? null,
      cycles: r.cycles
    }));
    const last = rows[rows.length - 1];
    return {
      rows: records,
      next: rows.length === limit && last ? { startTs: last.start_ts, endTs: last.end_ts, id: last.id } : null
    };
  }
  /** Signals only: episodes are small and are the long-run evidence, so they are never pruned. */
  prune(olderThanTs) {
    this.db.prepare("DELETE FROM signals WHERE ts < ?").run(olderThanTs);
    this.db.exec("PRAGMA incremental_vacuum;");
    this.truncateWal();
  }
  pruneStep(olderThanTs, maxRows, maxPages) {
    const deleted = maxRows > 0 ? Number(
      this.db.prepare("DELETE FROM signals WHERE rowid IN (SELECT rowid FROM signals ORDER BY rowid LIMIT ?) AND ts < ?").run(maxRows, olderThanTs).changes
    ) : 0;
    if (maxPages > 0) this.db.exec(`PRAGMA incremental_vacuum(${Math.floor(maxPages)});`);
    const freePages = Number(this.db.prepare("PRAGMA freelist_count").get().freelist_count);
    return { deleted, freePages };
  }
  truncateWal() {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  }
  close() {
    this.db.close();
  }
};

// src/scheduler.ts
import { EventEmitter as EventEmitter2 } from "node:events";

// src/historyPrune.ts
async function pruneHistory(storage, olderThanTs, opts = {}) {
  const rows = opts.rows ?? 500;
  const pages = opts.pages ?? 512;
  const pauseMs = opts.pauseMs ?? 200;
  const t0 = Date.now();
  let deleted = 0;
  let slices = 0;
  let freePages = 0;
  let deleting = true;
  for (; ; ) {
    const step = storage.pruneStep(olderThanTs, deleting ? rows : 0, pages);
    slices++;
    deleted += step.deleted;
    freePages = step.freePages;
    if (step.deleted === 0) deleting = false;
    if (!deleting && step.freePages === 0) break;
    if (opts.stopped?.()) return { deleted, slices, freePages, ms: Date.now() - t0 };
    await sleep(pauseMs);
  }
  storage.truncateWal();
  return { deleted, slices, freePages, ms: Date.now() - t0 };
}

// src/matching/engine.ts
function pairKeyOf(underlying, expiryDate, strike, kind, expiryTs) {
  return `${underlying}-${expiryTag(expiryDate, expiryTs)}-${strike}-${kind === "call" ? "C" : "P"}`;
}
function expiryTag(expiryDate, expiryTs) {
  if (expiryTs == null) return expiryDate;
  const d = new Date(expiryTs);
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  if (h === 8 && m === 0) return expiryDate;
  return `${expiryDate}T${String(h).padStart(2, "0")}${m ? String(m).padStart(2, "0") : ""}`;
}
function expiryOffsetDays(a, b2) {
  return Math.round((a - b2) / 864e5);
}
function matchChain(input) {
  const { now, underlying, config } = input;
  const grid = /* @__PURE__ */ new Map();
  const anchors = input.chains.filter((c) => c.anchor !== false);
  for (const chain of anchors) {
    for (const inst of chain.instruments) {
      if (inst.underlying !== underlying || inst.expiryTs <= now) continue;
      const key = pairKeyOf(underlying, inst.expiryDate, inst.strike, inst.kind, inst.expiryTs);
      let point = grid.get(key);
      if (!point) {
        point = { pairKey: key, expiryTs: inst.expiryTs, expiryDate: inst.expiryDate, strike: inst.strike, kind: inst.kind, legs: {} };
        grid.set(key, point);
      }
      point.legs[chain.venue] = {
        venue: chain.venue,
        instrumentId: inst.instrumentId,
        quote: chain.quotes.get(inst.instrumentId) ?? null
      };
    }
  }
  const secondaryVenues = [];
  for (const c of input.chains) if (c.anchor === false && !secondaryVenues.includes(c.venue)) secondaryVenues.push(c.venue);
  for (const s of input.synthesizers ?? []) if (!secondaryVenues.includes(s.venue)) secondaryVenues.push(s.venue);
  const rows = [];
  const matchedSecondaryIds = /* @__PURE__ */ new Set();
  for (const point of grid.values()) {
    let reason;
    for (const venue of secondaryVenues) {
      const chain = input.chains.find((c) => c.anchor === false && c.venue === venue);
      const synth = input.synthesizers?.find((s) => s.venue === venue);
      const listed2 = (chain?.instruments ?? []).filter((o) => o.underlying === underlying);
      const sameKindAndTenor = listed2.filter(
        (o) => o.kind === point.kind && Math.abs(o.expiryTs - point.expiryTs) <= config.expiryToleranceMs
      );
      const exact = sameKindAndTenor.find((o) => o.strike === point.strike);
      if (exact) {
        matchedSecondaryIds.add(exact.instrumentId);
        const offDays = expiryOffsetDays(exact.expiryTs, point.expiryTs);
        point.legs[venue] = {
          venue,
          instrumentId: exact.instrumentId,
          quote: chain?.quotes.get(exact.instrumentId) ?? null,
          expiryOffsetDays: offDays || void 0,
          note: "listed" + (offDays !== 0 ? `,expiry_off_${offDays}d` : "")
        };
        continue;
      }
      let nearest = null;
      let nearestDist = Infinity;
      for (const o of sameKindAndTenor) {
        const dist = Math.abs(o.strike - point.strike);
        if (dist < nearestDist) {
          nearest = o;
          nearestDist = dist;
        }
      }
      if (nearest && nearestDist <= config.maxStrikeRelDist * point.strike) {
        matchedSecondaryIds.add(nearest.instrumentId);
        const nOff = expiryOffsetDays(nearest.expiryTs, point.expiryTs);
        let note = `nearest_strike_${nearest.strike}`;
        if (nOff !== 0) note += `,expiry_off_${nOff}d`;
        point.legs[venue] = {
          venue,
          instrumentId: nearest.instrumentId,
          quote: chain?.quotes.get(nearest.instrumentId) ?? null,
          strikeOffset: nearest.strike - point.strike,
          expiryOffsetDays: nOff || void 0,
          note
        };
        continue;
      }
      if (!synth) {
        reason ??= `no_${venue}_data`;
        continue;
      }
      if (point.expiryTs - now > synth.maxTenorMs) {
        reason ??= `beyond_${venue}_max_tenor`;
        continue;
      }
      const result = synth.quote(point.strike, point.expiryTs, point.kind);
      if ("quote" in result) {
        point.legs[venue] = { venue, instrumentId: result.quote.instrumentId, quote: result.quote, note: "amm_synthetic" };
      } else {
        reason ??= result.rejected;
      }
    }
    const legs = Object.values(point.legs);
    let matchType = "unmatched_no_counterpart";
    if (legs.length >= 2) matchType = legs.some((l) => l?.strikeOffset) ? "interpolated" : "exact_match";
    rows.push({
      pairKey: point.pairKey,
      underlying,
      expiryTs: point.expiryTs,
      expiryDate: point.expiryDate,
      strike: point.strike,
      kind: point.kind,
      matchType,
      unmatchedReason: matchType === "unmatched_no_counterpart" ? reason ?? "no_counterpart" : void 0,
      legs: point.legs
    });
  }
  for (const chain of input.chains) {
    if (chain.anchor !== false) continue;
    for (const o of chain.instruments) {
      if (o.underlying !== underlying || matchedSecondaryIds.has(o.instrumentId) || o.expiryTs <= now) continue;
      rows.push({
        pairKey: pairKeyOf(underlying, o.expiryDate, o.strike, o.kind, o.expiryTs),
        underlying,
        expiryTs: o.expiryTs,
        expiryDate: o.expiryDate,
        strike: o.strike,
        kind: o.kind,
        matchType: "unmatched_no_counterpart",
        unmatchedReason: "no_anchor_listing",
        legs: {
          [chain.venue]: { venue: chain.venue, instrumentId: o.instrumentId, quote: chain.quotes.get(o.instrumentId) ?? null }
        }
      });
    }
  }
  return rows;
}

// src/signals/olive.ts
function oliveCapacityCap(input) {
  const { kind, strike, collateral, custody, poolLiquidityUsd } = input;
  const custodyCap = custody == null ? null : kind === "call" ? custody.underlyingFree : custody.usdcFreeUsd != null && strike > 0 ? custody.usdcFreeUsd / strike : null;
  const fallbackCap = poolLiquidityUsd != null && collateral > 0 ? Math.floor(poolLiquidityUsd / collateral) : null;
  return { cap: custodyCap ?? fallbackCap, estimated: custodyCap == null && poolLiquidityUsd != null };
}
function oliveExecutionImpact(input) {
  const { kind, strike, size, custody } = input;
  const owned = kind === "call" ? custody.underlyingOwned : custody.usdcOwnedUsd;
  const free = kind === "call" ? custody.underlyingFree : custody.usdcFreeUsd;
  const perUnit = kind === "call" ? 1 : strike;
  if (owned == null || owned <= 0 || free == null) return { movesRate: false, vwapEntry: null };
  const endUtil = (owned - free + size * perUnit) / owned;
  const movesRate = endUtil > 0.9;
  const curve = kind === "call" ? custody.tokenCurve : custody.usdcCurve;
  const p = input.priceFill;
  if (!p || p.entryPrice == null || curve == null || curve.length === 0 || p.spot == null || !(p.vol > 0) || !(p.tauYears > 0)) {
    return { movesRate, vwapEntry: null };
  }
  const ds = custody.demandSurface;
  if (ds?.status === "unavailable") return { movesRate, vwapEntry: null };
  const side = ds?.surface ? kind === "call" ? ds.surface.calls : ds.surface.puts : null;
  const heldUsd = ds?.heldUsd ? kind === "call" ? ds.heldUsd.calls : ds.heldUsd.puts : null;
  if (side && (heldUsd == null || p.nowSec == null || p.expiresAtSec == null)) return { movesRate, vwapEntry: null };
  const fill = expectedFillVwap({
    kind,
    strike,
    spot: p.spot,
    vol: p.vol,
    tauYears: p.tauYears,
    size,
    curve,
    free,
    owned,
    perUnitLocked: perUnit,
    fixedRate: kind === "call" ? custody.tokenFixedRate ?? null : custody.usdcFixedRate ?? null,
    curveShape: custody.curveShape ?? "linear",
    surface: side ? { side, heldUsd, nowSec: p.nowSec, expiresAtSec: p.expiresAtSec } : null
  });
  if (fill && p.quotedMark > 0 && Math.abs(fill.quoteEntry - p.quotedMark) <= 0.02 * p.quotedMark) {
    return { movesRate, vwapEntry: fill.vwapEntry };
  }
  return { movesRate, vwapEntry: null };
}
var OLIVE_CLIP_SEARCH_STEPS = 20;
function bestOliveClip(expectedTotal, maxSize, steps = OLIVE_CLIP_SEARCH_STEPS) {
  if (!(maxSize > 0)) return null;
  let best = null;
  let maxProfitableSize = null;
  for (let i = 1; i <= steps; i++) {
    const size = maxSize * i / steps;
    const total = expectedTotal(size);
    if (total == null) continue;
    if (best == null || total > best.total) best = { size, total };
    if (total > 0) maxProfitableSize = size;
  }
  return best ? { bestSize: best.size, bestTotal: best.total, maxProfitableSize } : null;
}

// src/signals/engine.ts
function isPersistWorthy(s) {
  return (s.isOpportunity || s.isProfitable) && s.maxExecutableSize != null && s.maxExecutableSize > 0 && !s.flags.includes("direction_limited");
}
function round2(v, dp) {
  if (v == null || !Number.isFinite(v)) return null;
  const f = Math.pow(10, dp);
  return Math.round(v * f) / f;
}
var positive3 = (v) => v != null && v > 0 ? v : null;
var isAmm = (venue) => VENUE_SPECS[venue].quoteKind === "amm_synthetic";
function computeSignals(rows, cfg, now, spotByUnderlying = {}) {
  const fees = { ...feeModels(cfg), ...cfg.extraFeeModels };
  const signals = [];
  for (const row of rows) {
    const best = signalForRow(row, cfg, fees, now, spotByUnderlying);
    if (best) signals.push(best);
  }
  return sortSignals(signals);
}
async function computeSignalsYielding(rows, cfg, now, spotByUnderlying = {}, yieldFn, chunk = 250) {
  const fees = { ...feeModels(cfg), ...cfg.extraFeeModels };
  const signals = [];
  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && i % chunk === 0) await yieldFn();
    const best = signalForRow(rows[i], cfg, fees, now, spotByUnderlying);
    if (best) signals.push(best);
  }
  return sortSignals(signals);
}
function signalForRow(row, cfg, fees, now, spotByUnderlying) {
  const indexMedian = rowIndexMedian(row);
  const venues = VENUE_ORDER.filter((v) => {
    const q = row.legs[v]?.quote;
    return q?.iv && fees[v] && (!isAmm(v) || q.mark);
  });
  const candidates2 = [];
  const inverted = [];
  for (const buy of venues) {
    for (const sell of venues) {
      if (buy === sell) continue;
      const bq = row.legs[buy].quote;
      const sq = row.legs[sell].quote;
      if (sq.iv < bq.iv || sq.iv === bq.iv && isAmm(sell)) {
        if (crossesSingleMaker(buy, bq, sell, sq)) inverted.push(evaluatePair(row, buy, sell, cfg, fees, now, spotByUnderlying, indexMedian, true));
        continue;
      }
      candidates2.push(evaluatePair(row, buy, sell, cfg, fees, now, spotByUnderlying, indexMedian));
    }
  }
  if (candidates2.length === 0) return null;
  candidates2.sort(comparePairs);
  const top = inverted.filter(isHeadlineProfitable).sort(comparePairs)[0];
  if (top && comparePairs(top, candidates2[0]) < 0) {
    if (candidates2[0].isOpportunity && candidates2[0].isProfitable) top.isOpportunity = true;
    inverted.splice(inverted.indexOf(top), 1);
    candidates2.unshift(top);
  }
  const [best, ...rest] = candidates2;
  const makerExtras = [...rest.slice(3), ...inverted].filter((c) => c.flags.includes(MAKER_FLAG) && (c.netAfterCapitalUsdc ?? 0) > 0).sort((a, b2) => (honestTotalNetUsdc(b2) ?? -Infinity) - (honestTotalNetUsdc(a) ?? -Infinity)).slice(0, 2);
  const alternatives = [...rest.slice(0, 3), ...makerExtras];
  if (alternatives.length > 0) best.alternatives = alternatives.map(toAlternative);
  const kept = new Set(alternatives);
  const more = [...rest.slice(3), ...inverted].filter((c) => !kept.has(c) && (c.netAfterCapitalUsdc ?? 0) > 0 && (c.totalNetUsdc ?? 0) > 0);
  if (more.length > 0) best.moreRoutes = more.map(toAlternative);
  return best;
}
function sortSignals(signals) {
  signals.sort(
    (a, b2) => (b2.isOpportunity ? 1 : 0) - (a.isOpportunity ? 1 : 0) || (b2.isProfitable ? 1 : 0) - (a.isProfitable ? 1 : 0) || b2.score - a.score
  );
  return signals;
}
var MAKER_FLAG = "single_maker";
function crossesSingleMaker(buy, bq, sell, sq) {
  if (isAmm(buy) || isAmm(sell)) return false;
  if (!bq.flags?.includes(MAKER_FLAG) && !sq.flags?.includes(MAKER_FLAG)) return false;
  const bid = positive3(sq.bid);
  const ask = positive3(bq.ask);
  return bid != null && ask != null && bid > ask;
}
function comparePairs(a, b2) {
  const limited = (s) => s.flags.includes("direction_limited") ? 1 : 0;
  const blocked = (s) => s.flags.some((f) => NON_EXECUTABLE_FLAGS.has(f)) ? 1 : 0;
  const honest = (s) => honestTotalNetUsdc(s) ?? -Infinity;
  return limited(a) - limited(b2) || blocked(a) - blocked(b2) || honest(b2) - honest(a) || (b2.netAfterCapitalUsdc ?? -Infinity) - (a.netAfterCapitalUsdc ?? -Infinity) || (b2.ivSpreadVols ?? 0) - (a.ivSpreadVols ?? 0);
}
function toAlternative(s) {
  return {
    buyVenue: s.buyVenue,
    sellVenue: s.sellVenue,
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
    flags: s.flags
  };
}
var INDEX_DRIFT = 5e-3;
var NOT_SPOT_INDEX = /* @__PURE__ */ new Set(["olive", "coincall"]);
function indexDrifted(row, venue, median3 = rowIndexMedian(row)) {
  if (NOT_SPOT_INDEX.has(venue)) return false;
  const own = row.legs[venue]?.quote?.indexPrice;
  if (own == null || !(own > 0) || median3 == null) return false;
  return Math.abs(own / median3 - 1) > INDEX_DRIFT;
}
function rowIndexMedian(row) {
  const all = VENUE_ORDER.filter((v) => !NOT_SPOT_INDEX.has(v)).map((v) => row.legs[v]?.quote?.indexPrice).filter((x) => x != null && x > 0).sort((a, b2) => a - b2);
  if (all.length < 3) return null;
  const mid = all.length / 2;
  return all.length % 2 ? all[Math.floor(mid)] : (all[mid - 1] + all[mid]) / 2;
}
function evaluatePair(row, buy, sell, cfg, fees, now, spotByUnderlying, indexMedian, ivInverted = false) {
  const bq = row.legs[buy].quote;
  const sq = row.legs[sell].quote;
  const pair = VENUE_ORDER.filter((v) => v === buy || v === sell);
  const flags = [];
  const flag = (f) => {
    if (!flags.includes(f)) flags.push(f);
  };
  if (pair.some(isAmm)) flag("amm_pool_depth_unknown");
  if (ivInverted) flag("iv_inverted");
  for (const v of pair) {
    if (isAmm(v)) continue;
    const q = row.legs[v].quote;
    const bid = positive3(q.bid);
    const ask = positive3(q.ask);
    const [touch, touchSize] = v === buy ? [ask, q.askSize] : [bid, q.bidSize];
    if (touch == null) {
      flag(bid != null || ask != null ? "one_sided" : "no_book");
      continue;
    }
    if (VENUE_SPECS[v].sizeUnpublished) flag("size_unknown");
    else if ((touchSize ?? 0) < cfg.minBookSize) flag("thin_book");
    if (bid != null && ask != null && (ask - bid) / ((ask + bid) / 2) > cfg.maxRelBookWidth) flag("wide_book");
  }
  if (pair.some((v) => indexDrifted(row, v, indexMedian))) flag("index_drift");
  for (const v of pair) {
    if (!isAmm(v) && row.legs[v].quote.ts < now - cfg.staleQuoteMs) flag("stale");
  }
  for (const v of pair) for (const f of row.legs[v].quote.flags ?? []) flag(f);
  if (VENUE_SPECS[buy].settlementAsset(row.kind, row.underlying) !== VENUE_SPECS[sell].settlementAsset(row.kind, row.underlying)) {
    flag("settlement_asset_mismatch");
  }
  const spreadVols = (sq.iv - bq.iv) * 100;
  const spreadBps = (sq.iv - bq.iv) / sq.iv * 1e4;
  if (!VENUE_SPECS[sell].canSell(row.underlying)) {
    flag("direction_limited");
  }
  const tau = yearsBetween(now, row.expiryTs);
  const tteDays = tau * 365;
  if (tteDays < cfg.nearExpiryDays) flag("near_expiry");
  if (pair.some((v) => row.expiryTs - now < VENUE_SPECS[v].tradingCutoffMs)) flag("trading_cutoff");
  const refVenue = pair.find((v) => !isAmm(v)) ?? buy;
  const rq = row.legs[refVenue].quote;
  const otherQ = refVenue === buy ? sq : bq;
  const spot = rq.indexPrice ?? spotByUnderlying[row.underlying] ?? rq.forward ?? null;
  const takePrice = (v, q) => isAmm(v) ? q.mark : positive3(q.ask) ?? q.mark ?? null;
  const hitPrice = (v, q) => isAmm(v) ? q.mark : positive3(q.bid) ?? q.mark ?? null;
  const buyLegPrice = takePrice(buy, bq);
  const sellLegPrice = hitPrice(sell, sq);
  const feeNotional = spot ?? row.strike;
  let costsUsdc = 0;
  for (const v of pair) {
    const legPrice = v === buy ? buyLegPrice : sellLegPrice;
    costsUsdc += fees[v].perContract({
      legPrice,
      notional: feeNotional,
      underlying: row.underlying,
      kind: row.kind,
      strike: row.strike,
      tteDays,
      side: v === buy ? "buy" : "sell"
    });
  }
  const orderFees = (total) => pair.reduce((t, v) => t - fees[v].perOrder, total);
  const collateral = row.kind === "call" ? spot ?? row.strike : row.strike;
  const capitalUsdc = cfg.capitalBasis === "margin" && spot != null && spot > 0 && sellLegPrice != null ? pairCapitalUsd(sell, buyLegPrice, collateral, {
    underlying: row.underlying,
    kind: row.kind,
    spot,
    strike: row.strike,
    mark: sellLegPrice,
    tauYears: tau,
    vol: sq.iv ?? null
  }) : collateral;
  const capitalCostUsdc = capitalDragUsd(capitalUsdc, cfg.capitalBorrowRateApr, tau, cfg.capitalFreeDays);
  const mismatchedLegs = pair.some(
    (v) => (row.legs[v].strikeOffset ?? 0) !== 0 || (row.legs[v].expiryOffsetDays ?? 0) !== 0
  );
  if (mismatchedLegs) flag("mismatched_legs");
  const entryPrice = mismatchedLegs ? null : buyLegPrice;
  const exitPrice = mismatchedLegs ? null : sellLegPrice;
  const grossEdgeUsdc = entryPrice != null && exitPrice != null ? exitPrice - entryPrice : null;
  let indexGapUsdc = null;
  if (flags.includes("wrapper_basis") && entryPrice != null && exitPrice != null && tau > 0) {
    const forwards = positive3(bq.forward) != null && positive3(sq.forward) != null;
    const level = (v, q) => forwards || VENUE_SPECS[v].settlesOnFuture?.(row.underlying) ? positive3(q.forward) : positive3(q.indexPrice);
    const buyLevel = level(buy, bq);
    const sellLevel = level(sell, sq);
    if (buyLevel != null && sellLevel != null) {
      const base2 = { kind: row.kind, strike: row.strike, tauYears: tau };
      const vol = impliedVol(exitPrice, { ...base2, discountFactor: 1, forward: sellLevel }) ?? sq.iv;
      indexGapUsdc = levelGapUsdc({ ...base2, vol, buyLevel, sellLevel });
    }
  } else if (entryPrice != null && exitPrice != null && tau > 0) {
    const ratio = usdtLevelRatio(buy, sell, row.underlying, cfg.usdtUsd);
    const sellLevel = positive3(sq.forward) ?? positive3(bq.forward) ?? positive3(spot);
    if (ratio != null && sellLevel != null) {
      indexGapUsdc = levelGapUsdc({ kind: row.kind, strike: row.strike, tauYears: tau, vol: sq.iv, buyLevel: sellLevel * ratio, sellLevel });
    }
  }
  const netEdgeUsdc = grossEdgeUsdc != null ? grossEdgeUsdc - (indexGapUsdc ?? 0) - costsUsdc : null;
  const netAfterCapitalUsdc = netEdgeUsdc != null ? netEdgeUsdc - capitalCostUsdc : null;
  let bookSize = null;
  let anyBookLeg = false;
  let missingSide = false;
  for (const v of pair) {
    if (isAmm(v)) continue;
    anyBookLeg = true;
    const q = row.legs[v].quote;
    const side = v === buy ? positive3(q.ask) != null ? q.askSize ?? 0 : null : positive3(q.bid) != null ? q.bidSize ?? 0 : null;
    if (side == null || VENUE_SPECS[v].sizeUnpublished) missingSide = true;
    else bookSize = bookSize == null ? side : Math.min(bookSize, side);
  }
  if (!anyBookLeg || missingSide) bookSize = null;
  const custody = pair.includes("olive") ? cfg.poolCustodyByAsset[row.underlying] : void 0;
  let maxExecutableSize = mismatchedLegs ? null : bookSize;
  if (!mismatchedLegs && bookSize != null && pair.includes("olive")) {
    const { cap, estimated } = oliveCapacityCap({
      kind: row.kind,
      strike: row.strike,
      collateral,
      custody,
      poolLiquidityUsd: cfg.poolLiquidityUsdByAsset[row.underlying]
    });
    if (cap != null && cap < bookSize) {
      maxExecutableSize = cap;
      flag("pool_capacity_capped");
      if (estimated) flag("pool_capacity_estimated");
    }
  }
  let expectedEntryUsdc = null;
  let expectedNetAfterCapitalUsdc = null;
  let expectedTotalNetUsdc = null;
  const oracleVol = bq.iv / (1 + (bq.oliveSurfaceMarkup ?? 0));
  if (custody != null && maxExecutableSize != null && maxExecutableSize > 0) {
    const impact = oliveExecutionImpact({
      kind: row.kind,
      strike: row.strike,
      size: maxExecutableSize,
      custody,
      priceFill: buy === "olive" && !mismatchedLegs ? { spot, vol: oracleVol, tauYears: tau, quotedMark: bq.mark ?? 0, entryPrice, nowSec: now / 1e3, expiresAtSec: row.expiryTs / 1e3 } : null
    });
    if (impact.movesRate) flag("execution_moves_rate");
    if (impact.vwapEntry != null && entryPrice != null) {
      expectedEntryUsdc = impact.vwapEntry;
      if (netAfterCapitalUsdc != null) {
        expectedNetAfterCapitalUsdc = netAfterCapitalUsdc - (impact.vwapEntry - entryPrice);
        expectedTotalNetUsdc = orderFees(expectedNetAfterCapitalUsdc * maxExecutableSize);
      }
    }
  }
  let bestClip = null;
  if (expectedTotalNetUsdc != null && custody != null && netAfterCapitalUsdc != null && netAfterCapitalUsdc > 0 && entryPrice != null) {
    const priced = (size) => {
      const { vwapEntry } = oliveExecutionImpact({
        kind: row.kind,
        strike: row.strike,
        size,
        custody,
        priceFill: { spot, vol: oracleVol, tauYears: tau, quotedMark: bq.mark ?? 0, entryPrice, nowSec: now / 1e3, expiresAtSec: row.expiryTs / 1e3 }
      });
      return vwapEntry != null ? orderFees((netAfterCapitalUsdc - (vwapEntry - entryPrice)) * size) : null;
    };
    bestClip = bestOliveClip(priced, maxExecutableSize);
  }
  if (buy === "olive" && expectedTotalNetUsdc == null && maxExecutableSize != null && maxExecutableSize > 0 && netAfterCapitalUsdc != null) {
    flag("fill_model_skipped");
  }
  const totalNetUsdc = maxExecutableSize != null && maxExecutableSize > 0 && netAfterCapitalUsdc != null ? orderFees(netAfterCapitalUsdc * maxExecutableSize) : null;
  const roiApyPct = netAfterCapitalUsdc != null && capitalUsdc > 0 && tau > 0 ? netAfterCapitalUsdc / capitalUsdc / tau * 100 : null;
  const windowHours = Math.max(...pair.map((v) => settlementWindowHours(v, row.underlying)));
  const delta = rq.greeks?.delta;
  const settlementBasisUsdc = typeof delta === "number" && Number.isFinite(delta) && spot != null ? Math.abs(delta) * spot * rq.iv * Math.sqrt(windowHours / (365 * 24)) : null;
  const refBid = positive3(rq.bid);
  const refAsk = positive3(rq.ask);
  const refMark = rq.mark ?? null;
  const refMid = refBid != null && refAsk != null ? (refBid + refAsk) / 2 : refMark;
  let syntheticCrossCheckUsdc = null;
  let crossCheckDeviationUsdc = null;
  const bookVsMarkUsdc = refMid != null && refMark != null ? refMid - refMark : null;
  if (refMark != null && tau > 0) {
    const forward = rq.forward ?? spot;
    const df = rq.discountFactor ?? 1;
    if (forward != null && forward > 0) {
      const reprice = bsPrice({ forward, strike: row.strike, tauYears: tau, vol: otherQ.iv, discountFactor: df, kind: row.kind });
      syntheticCrossCheckUsdc = refMark - reprice;
      const vega = rq.greeks?.vega;
      if (typeof vega === "number" && Number.isFinite(vega)) {
        crossCheckDeviationUsdc = syntheticCrossCheckUsdc - vega * 100 * (rq.iv - otherQ.iv);
      }
      const selfReprice = bsPrice({ forward, strike: row.strike, tauYears: tau, vol: rq.iv, discountFactor: df, kind: row.kind });
      if (Math.abs(refMark - selfReprice) > Math.max(0.3, 0.05 * Math.abs(refMark))) flag("iv_mark_inconsistent");
    }
  }
  if (bookVsMarkUsdc != null && grossEdgeUsdc != null) {
    if (Math.abs(bookVsMarkUsdc) > Math.max(1, 0.5 * Math.abs(grossEdgeUsdc))) flag("price_distortion");
  }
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
    ivSpreadVols: round2(spreadVols, 2),
    ivSpreadBps: round2(spreadBps, 1),
    entryPriceUsdc: round2(entryPrice, 4),
    exitPriceUsdc: round2(exitPrice, 4),
    edgeUsdc: round2(grossEdgeUsdc, 4),
    ...indexGapUsdc != null ? { indexGapUsdc: round2(indexGapUsdc, 4) } : {},
    netEdgeUsdc: round2(netEdgeUsdc, 4),
    netAfterCapitalUsdc: round2(netAfterCapitalUsdc, 4),
    costsUsdc: round2(costsUsdc, 4) ?? 0,
    capitalCostUsdc: round2(capitalCostUsdc, 4) ?? 0,
    capitalUsdc: round2(capitalUsdc, 2),
    maxExecutableSize: maxExecutableSize != null ? round2(maxExecutableSize, 4) : null,
    totalNetUsdc: round2(totalNetUsdc, 2),
    expectedEntryUsdc: round2(expectedEntryUsdc, 4),
    expectedNetAfterCapitalUsdc: round2(expectedNetAfterCapitalUsdc, 4),
    expectedTotalNetUsdc: round2(expectedTotalNetUsdc, 2),
    ...bestClip ? {
      bestClipSize: round2(bestClip.bestSize, 4),
      bestClipExpectedTotalUsdc: round2(bestClip.bestTotal, 2),
      maxProfitableSize: bestClip.maxProfitableSize != null ? round2(bestClip.maxProfitableSize, 4) : null
    } : {},
    roiApyPct: round2(roiApyPct, 2),
    settlementBasisUsdc: round2(settlementBasisUsdc, 4),
    syntheticCrossCheckUsdc: round2(syntheticCrossCheckUsdc, 4),
    crossCheckDeviationUsdc: round2(crossCheckDeviationUsdc, 4),
    bookVsMarkUsdc: round2(bookVsMarkUsdc, 4),
    score: round2(score, 2) ?? 0,
    isOpportunity: executable && spreadVols >= cfg.ivSpreadThresholdVols,
    // ≥ 0 but for iv_inverted pairs
    isProfitable: netAfterCapitalUsdc != null && netAfterCapitalUsdc > 0,
    buyVenue: buy,
    sellVenue: sell,
    flags,
    ts: now
  };
}

// src/signals/surfaceChecks.ts
var SMILE_OUTLIER_MIN_VOLS = 5;
var SMILE_OUTLIER_LOCAL_MULT = 1.5;
var CALENDAR_TOLERANCE = 0.02;
var SURFACE_MIN_TTE_MS = 864e5;
function surfaceFlags(rows, now) {
  const out = /* @__PURE__ */ new Map();
  const add = (p, flag) => {
    const byVenue = out.get(p.pairKey) ?? /* @__PURE__ */ new Map();
    byVenue.set(p.venue, [...byVenue.get(p.venue) ?? [], flag]);
    out.set(p.pairKey, byVenue);
  };
  const groups = /* @__PURE__ */ new Map();
  for (const r of rows) {
    for (const [v, leg] of Object.entries(r.legs)) {
      const iv = leg.quote?.iv;
      if (iv == null || !(iv > 0) || VENUE_SPECS[v].quoteKind === "amm_synthetic" || (leg.strikeOffset ?? 0) !== 0) continue;
      if (r.expiryTs - now < SURFACE_MIN_TTE_MS) continue;
      const k = `${v}|${r.kind}`;
      const list2 = groups.get(k) ?? [];
      list2.push({ pairKey: r.pairKey, venue: v, strike: r.strike, expiryTs: r.expiryTs, iv });
      groups.set(k, list2);
    }
  }
  for (const points of groups.values()) {
    const byExpiry = /* @__PURE__ */ new Map();
    for (const p of points) byExpiry.set(p.expiryTs, [...byExpiry.get(p.expiryTs) ?? [], p]);
    for (const slice of byExpiry.values()) {
      slice.sort((a, b2) => a.strike - b2.strike);
      if (slice.length < 3) continue;
      const dev = [];
      for (let i = 1; i < slice.length - 1; i++) {
        const [a, p, b2] = [slice[i - 1], slice[i], slice[i + 1]];
        const line = a.iv + (b2.iv - a.iv) * (p.strike - a.strike) / (b2.strike - a.strike);
        dev.push({ p, d: Math.abs(p.iv - line) * 100 });
      }
      dev.forEach(({ p, d }, i) => {
        const neighbours = [dev[i - 1]?.d ?? 0, dev[i + 1]?.d ?? 0];
        if (d >= SMILE_OUTLIER_MIN_VOLS && neighbours.every((n) => d >= SMILE_OUTLIER_LOCAL_MULT * n)) add(p, "smile_outlier");
      });
    }
    const byStrike = /* @__PURE__ */ new Map();
    for (const p of points) byStrike.set(p.strike, [...byStrike.get(p.strike) ?? [], p]);
    for (const line of byStrike.values()) {
      line.sort((a, b2) => a.expiryTs - b2.expiryTs);
      for (let i = 1; i < line.length; i++) {
        const [a, b2] = [line[i - 1], line[i]];
        const tA = (a.expiryTs - now) / (365 * 864e5);
        const tB = (b2.expiryTs - now) / (365 * 864e5);
        if (!(tA > 0) || !(tB > tA)) continue;
        if (b2.iv * b2.iv * tB < a.iv * a.iv * tA * (1 - CALENDAR_TOLERANCE)) add(b2, "calendar_inversion");
      }
    }
  }
  return out;
}

// src/signals/parity.ts
var DERIBIT_FUTURE_TAKER = 35e-5;
var DERIBIT_FUTURE_DELIVERY = 25e-5;
function bestSides(row, ctx) {
  let buy = null;
  let sell = null;
  for (const v of VENUE_ORDER) {
    const q = row.legs[v]?.quote;
    if (!q || (row.legs[v]?.strikeOffset ?? 0) !== 0) continue;
    const eff = effectivePrices(row, v, ctx);
    if (eff.buyEff != null && (buy == null || eff.buyEff < buy.price)) buy = { venue: v, price: eff.buyEff, size: q.askSize ?? null, iv: q.iv ?? null, flags: eff.flags };
    if (eff.sellEff != null && (sell == null || eff.sellEff > sell.price)) sell = { venue: v, price: eff.sellEff, size: q.bidSize ?? null, iv: q.iv ?? null, flags: eff.flags };
  }
  return { buy, sell };
}
var minSize = (a, b2) => a == null || b2 == null ? null : Math.min(a, b2);
function computeParity(rows, futures, ctx) {
  const futureByExpiry = new Map(futures.map((f) => [f.expiryTs, f]));
  const byContract = /* @__PURE__ */ new Map();
  for (const r of rows) {
    const k = `${r.expiryTs}|${r.strike}`;
    const e = byContract.get(k) ?? {};
    e[r.kind] = r;
    byContract.set(k, e);
  }
  const out = [];
  for (const { call, put } of byContract.values()) {
    if (!call || !put) continue;
    const fut = futureByExpiry.get(call.expiryTs);
    if (!fut || fut.ts < ctx.now - ctx.staleQuoteMs) continue;
    const tau = (call.expiryTs - ctx.now) / (365 * 864e5);
    if (!(tau > 0)) continue;
    const K = call.strike;
    const spot = ctx.spot ?? fut.indexPrice ?? K;
    const c = bestSides(call, ctx);
    const p = bestSides(put, ctx);
    const baseFlags = ["hedge_size_unverified"];
    if (ctx.referenceVenues?.includes(fut.venue)) baseFlags.push("reference_venue");
    if (tau * 365 < ctx.nearExpiryDays) baseFlags.push("near_expiry");
    const emit = (strategy, cs, ps, futPrice, locked, premium, collateral) => {
      const capital = capitalDragUsd(collateral + Math.max(0, -premium), ctx.capitalBorrowRateApr, tau, ctx.capitalFreeDays);
      const net = locked + premium - capital;
      const size = minSize(cs.size, ps.size);
      const legVenues = /* @__PURE__ */ new Set([cs.venue, ps.venue]);
      const flags = [.../* @__PURE__ */ new Set([...baseFlags, ...cs.flags, ...ps.flags])].filter((f) => !NON_EXECUTABLE_FLAGS.has(f));
      if ([...legVenues].some((v) => v !== fut.venue)) flags.push("settlement_basis");
      if ([...legVenues].some((v) => VENUE_SPECS[v].quoteKind === "amm_synthetic")) flags.push("fill_model_skipped");
      out.push({
        key: `${call.underlying}-${call.expiryDate}-${K}-${strategy}`,
        underlying: call.underlying,
        expiryTs: call.expiryTs,
        expiryDate: call.expiryDate,
        strike: K,
        strategy,
        callVenue: cs.venue,
        callPriceUsdc: round3(cs.price),
        putVenue: ps.venue,
        putPriceUsdc: round3(ps.price),
        futureVenue: fut.venue,
        futureId: fut.instrumentId,
        futurePriceUsdc: round3(futPrice),
        netPerUnitUsdc: round3(net),
        capitalCostUsdc: round3(capital),
        size,
        totalNetUsdc: size != null && size > 0 ? round3(net * size) : null,
        flags,
        ts: ctx.now
      });
    };
    const futFee = (price) => price * (DERIBIT_FUTURE_TAKER + DERIBIT_FUTURE_DELIVERY);
    if (c.buy && p.sell && fut.bid != null) {
      const fBid = fut.bid - futFee(fut.bid);
      emit("conversion", c.buy, p.sell, fBid, fBid - K, p.sell.price - c.buy.price, K);
    }
    if (c.sell && p.buy && fut.ask != null) {
      const fAsk = fut.ask + futFee(fut.ask);
      const gap = (kind, leg) => {
        const [buy, sell] = kind === "call" ? [fut.venue, leg.venue] : [leg.venue, fut.venue];
        const ratio = usdtLevelRatio(buy, sell, call.underlying, ctx.usdtUsd);
        if (ratio == null || leg.iv == null) return 0;
        return levelGapUsdc({ kind, strike: K, tauYears: tau, vol: leg.iv, buyLevel: fut.ask * ratio, sellLevel: fut.ask });
      };
      emit("reversal", c.sell, p.buy, fAsk, K - fAsk - gap("call", c.sell) - gap("put", p.buy), c.sell.price - p.buy.price, spot);
    }
  }
  return out.sort((a, b2) => b2.netPerUnitUsdc - a.netPerUnitUsdc);
}
var round3 = (v) => Math.round(v * 1e4) / 1e4;

// src/latestChains.ts
var LatestChains = class {
  slots = /* @__PURE__ */ new Map();
  read(key, start, holdUntil, maxAgeMs, now = Date.now()) {
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { ts: 0, value: null, inflight: null };
      this.slots.set(key, slot);
    }
    const s = slot;
    if (!s.inflight) {
      s.inflight = start().then(
        (value) => {
          s.value = value;
          s.ts = Date.now();
          s.inflight = null;
          return value;
        },
        (err) => {
          if (!isTimeout(err)) s.value = null;
          s.inflight = null;
          throw err;
        }
      );
    }
    const prev = s.value != null && now - s.ts <= maxAgeMs ? s.value : null;
    if (prev == null) return s.inflight;
    const fresh = s.inflight.catch((err) => {
      if (isTimeout(err)) return prev;
      throw err;
    });
    fresh.catch(() => void 0);
    return Promise.race([fresh, holdUntil.then(() => prev, () => prev)]);
  }
};

// src/episodes.ts
function classifyPair(p) {
  if (p.buyVenue == null || p.sellVenue == null || p.flags.includes("direction_limited")) return null;
  if (p.netAfterCapitalUsdc == null || p.netAfterCapitalUsdc <= 0) return null;
  if (p.totalNetUsdc == null || p.totalNetUsdc <= 0) return null;
  if (p.flags.some((f) => f !== "reference_venue" && HEADLINE_BLOCKING_FLAGS.has(f))) return null;
  const reference = p.flags.includes("reference_venue");
  if (p.honestTotalNetUsdc != null && p.honestTotalNetUsdc > 0) return reference ? "reference" : "headline";
  return reference ? null : "quote_only";
}
function pairsOf(s, more = []) {
  return [
    { ...s, honestTotalNetUsdc: honestTotalNetUsdc(s) },
    ...s.alternatives ?? [],
    ...more
  ];
}
function underlyingActive(signals, parity) {
  if (signals.some((s) => pairsOf(s, s.moreRoutes).some((p) => classifyPair(p) != null))) return true;
  return parity.some((p) => p.netPerUnitUsdc > 0 && !p.flags.some((f) => HEADLINE_BLOCKING_FLAGS.has(f) && f !== "reference_venue"));
}
var EpisodeTracker = class {
  constructor(storage) {
    this.storage = storage;
  }
  storage;
  open = /* @__PURE__ */ new Map();
  cycle = 0;
  /** `moreRoutes`: each contract's routes beyond its alternatives (row 111), keyed by pairKey. */
  observe(signals, ts, parity = [], moreRoutes) {
    this.cycle++;
    for (const s of signals) {
      for (const p of pairsOf(s, moreRoutes?.get(s.pairKey))) {
        const tier = classifyPair(p);
        if (!tier) continue;
        this.see(`${s.pairKey}|${p.buyVenue}|${p.sellVenue}|${tier}`, ts, {
          pairKey: s.pairKey,
          underlying: s.underlying,
          buyVenue: p.buyVenue,
          sellVenue: p.sellVenue,
          tier,
          honest: p.honestTotalNetUsdc ?? 0,
          quoted: p.totalNetUsdc ?? 0,
          size: p.maxExecutableSize
        });
      }
    }
    for (const p of parity) {
      if (!(p.netPerUnitUsdc > 0) || p.flags.some((f) => HEADLINE_BLOCKING_FLAGS.has(f) && f !== "reference_venue")) continue;
      const [buyVenue, sellVenue] = p.strategy === "conversion" ? [p.callVenue, p.putVenue] : [p.putVenue, p.callVenue];
      this.see(`${p.key}|${buyVenue}|${sellVenue}|parity`, ts, {
        pairKey: p.key,
        underlying: p.underlying,
        buyVenue,
        sellVenue,
        tier: "parity",
        honest: p.netPerUnitUsdc,
        quoted: p.netPerUnitUsdc,
        size: p.size
      });
    }
    const closed = [];
    for (const [key, e] of this.open) {
      if (e.seenCycle === this.cycle) continue;
      this.open.delete(key);
      closed.push(strip(e));
    }
    if (closed.length > 0) this.storage.recordEpisodes(closed);
  }
  see(key, ts, o) {
    const e = this.open.get(key);
    if (e) {
      e.endTs = ts;
      e.cycles++;
      e.seenCycle = this.cycle;
      if (o.honest > e.peakHonestUsdc) {
        e.peakHonestUsdc = o.honest;
        e.peakQuotedUsdc = o.quoted;
        e.peakSize = o.size;
      }
      return;
    }
    this.open.set(key, {
      pairKey: o.pairKey,
      underlying: o.underlying,
      buyVenue: o.buyVenue,
      sellVenue: o.sellVenue,
      tier: o.tier,
      startTs: ts,
      endTs: ts,
      peakHonestUsdc: o.honest,
      peakQuotedUsdc: o.quoted,
      peakSize: o.size,
      cycles: 1,
      seenCycle: this.cycle
    });
  }
  /** Close everything still open (shutdown) — an episode cut short is still evidence. */
  flush() {
    const all = [...this.open.values()].map(strip);
    this.open.clear();
    if (all.length > 0) this.storage.recordEpisodes(all);
  }
  /** Episodes still running (not yet written) — included in summaries so a live gap is not invisible. */
  snapshotOpen() {
    return [...this.open.values()].map(strip);
  }
};
function strip({ seenCycle: _seen, ...rest }) {
  return rest;
}
function histQuantile(hist, n, q) {
  if (n === 0) return 0;
  let k = Math.min(n - 1, Math.floor(q * n));
  for (const v of [...hist.keys()].sort((a, b2) => a - b2)) {
    const m = hist.get(v);
    if (k < m) return v;
    k -= m;
  }
  return 0;
}
var SUSTAINED_MIN_MS = 10 * 6e4;
var SUSTAINED_MIN_USDC = 5;
function flickerGapMs(pollIntervalMs) {
  return Math.max(9e4, 3 * pollIntervalMs);
}
var isSustained = (f) => f.end - f.start >= SUSTAINED_MIN_MS && f.peak >= SUSTAINED_MIN_USDC;
var EpisodeSummarizer = class {
  constructor(joinGapMs = 0, flickerGapMs2 = 0) {
    this.joinGapMs = joinGapMs;
    this.flickerGapMs = flickerGapMs2;
  }
  joinGapMs;
  flickerGapMs;
  groups = /* @__PURE__ */ new Map();
  add(e) {
    const k = `${e.tier}|${e.underlying}|${e.buyVenue}|${e.sellVenue}`;
    let g = this.groups.get(k);
    if (!g) {
      g = {
        first: e,
        count: 0,
        cycleHist: /* @__PURE__ */ new Map(),
        maxCycles: 0,
        best: e,
        windows: 0,
        windowPeakSum: 0,
        windowPeak: 0,
        windowEnd: -Infinity,
        contracts: /* @__PURE__ */ new Map(),
        merged: 0,
        sustained: 0
      };
      this.groups.set(k, g);
    }
    const f = g.contracts.get(e.pairKey);
    if (f && e.startTs <= f.end + this.flickerGapMs) {
      f.end = Math.max(f.end, e.endTs);
      f.peak = Math.max(f.peak, e.peakHonestUsdc);
    } else {
      if (f) {
        g.merged++;
        if (isSustained(f)) g.sustained++;
      }
      g.contracts.set(e.pairKey, { start: e.startTs, end: e.endTs, peak: e.peakHonestUsdc });
    }
    g.count++;
    g.cycleHist.set(e.cycles, (g.cycleHist.get(e.cycles) ?? 0) + 1);
    if (e.cycles > g.maxCycles) g.maxCycles = e.cycles;
    if (e.peakHonestUsdc > g.best.peakHonestUsdc) g.best = e;
    if (e.startTs > g.windowEnd + this.joinGapMs) {
      g.windowPeakSum += g.windowPeak;
      g.windows++;
      g.windowPeak = 0;
    }
    g.windowPeak = Math.max(g.windowPeak, e.peakHonestUsdc);
    g.windowEnd = Math.max(g.windowEnd, e.endTs);
  }
  rows() {
    const out = [];
    for (const g of this.groups.values()) {
      let sustained = g.sustained;
      for (const f of g.contracts.values()) if (isSustained(f)) sustained++;
      out.push({
        tier: g.first.tier,
        underlying: g.first.underlying,
        buyVenue: g.first.buyVenue,
        sellVenue: g.first.sellVenue,
        count: g.count,
        oneCycleCount: g.cycleHist.get(1) ?? 0,
        mergedCount: g.merged + g.contracts.size,
        sustainedCount: sustained,
        medianCycles: histQuantile(g.cycleHist, g.count, 0.5),
        p90Cycles: histQuantile(g.cycleHist, g.count, 0.9),
        maxCycles: g.maxCycles,
        windows: g.windows,
        sumWindowPeakUsdc: Math.round((g.windowPeakSum + g.windowPeak) * 100) / 100,
        best: g.best
      });
    }
    const tierOrder = { headline: 0, parity: 1, reference: 2, quote_only: 3 };
    return out.sort((a, b2) => tierOrder[a.tier] - tierOrder[b2.tier] || b2.count - a.count);
  }
};
function episodeKey(e) {
  return `${e.pairKey}|${e.tier}|${e.buyVenue}|${e.sellVenue}|${e.startTs}`;
}
async function summarizeStoredEpisodes(storage, sinceTs, open, joinGapMs = 0, batchSize = 3e3, yieldFn = yieldToEventLoop, flickerGap = 0) {
  const s = new EpisodeSummarizer(joinGapMs, flickerGap);
  const pending = [...open].sort((a, b2) => a.startTs - b2.startTs);
  const openKeys = new Set(open.map(episodeKey));
  let i = 0;
  let cursor = null;
  for (; ; ) {
    const page = storage.readEpisodeBatch(sinceTs, cursor, batchSize);
    for (const e of page.rows) {
      if (openKeys.size > 0 && openKeys.has(episodeKey(e))) continue;
      while (i < pending.length && pending[i].startTs < e.startTs) s.add(pending[i++]);
      s.add(e);
    }
    if (!page.next) break;
    cursor = page.next;
    await yieldFn();
  }
  while (i < pending.length) s.add(pending[i++]);
  return s.rows();
}

// src/quietLane.ts
var QuietLane = class {
  constructor(every, holdMs, alwaysRead, warmUntil) {
    this.every = every;
    this.holdMs = holdMs;
    this.alwaysRead = alwaysRead;
    this.warmUntil = warmUntil;
  }
  every;
  holdMs;
  alwaysRead;
  warmUntil;
  cycle = 0;
  hotUntil = /* @__PURE__ */ new Map();
  lastRead = /* @__PURE__ */ new Map();
  get enabled() {
    return this.every > 1;
  }
  /** The underlyings to read fully this cycle; the rest reuse their last result (`hasResult`). */
  plan(underlyings, now, hasResult) {
    this.cycle++;
    const read = /* @__PURE__ */ new Set();
    underlyings.forEach((u, i) => {
      if (!this.enabled || now < this.warmUntil || this.alwaysRead.has(u) || !hasResult(u)) read.add(u);
      else if ((this.hotUntil.get(u) ?? -Infinity) > now) read.add(u);
      else if ((this.cycle + i) % this.every === 0) read.add(u);
    });
    for (const u of read) this.lastRead.set(u, now);
    return read;
  }
  /** A gap seen before this process started (stored episodes): the hold runs from it. */
  seed(underlying, lastActiveTs) {
    const until = lastActiveTs + this.holdMs;
    if (until > (this.hotUntil.get(underlying) ?? -Infinity)) this.hotUntil.set(underlying, until);
  }
  /** After a full read: a gap keeps the underlying in the fast lane for `holdMs`. */
  observe(underlying, active, now) {
    if (active) this.seed(underlying, now);
  }
  /** Underlyings currently in the slow lane — /api/health `runtime.quietUnderlyings`. */
  quiet(underlyings, now) {
    if (!this.enabled || now < this.warmUntil) return [];
    return underlyings.filter((u) => !this.alwaysRead.has(u) && (this.hotUntil.get(u) ?? -Infinity) <= now);
  }
  /** When the underlying was last read fully (ms), or undefined. */
  lastReadAt(underlying) {
    return this.lastRead.get(underlying);
  }
};

// src/rfqCandidates.ts
var YEAR_MS = 365 * 864e5;
var SCREEN_EXCLUDED = /* @__PURE__ */ new Set(["reference_venue", "indicative_quote", "wrapper_basis"]);
var positive4 = (v) => v != null && Number.isFinite(v) && v > 0 ? v : null;
function findRfqCandidates(rows, ctx) {
  const out = [];
  const minNet = ctx.minNetUsdc ?? 0;
  for (const row of rows) {
    if (row.expiryTs <= ctx.now) continue;
    const spot = ctx.spots[row.underlying] ?? null;
    const tau = (row.expiryTs - ctx.now) / YEAR_MS;
    const collateral = row.kind === "call" ? spot ?? row.strike : row.strike;
    const pricing = { fees: ctx.fees, spot, now: ctx.now, staleQuoteMs: ctx.staleQuoteMs };
    const venues = VENUE_ORDER.filter((v) => {
      const leg = row.legs[v];
      return leg?.quote != null && (leg.strikeOffset ?? 0) === 0 && (leg.expiryOffsetDays ?? 0) === 0;
    });
    const eff = new Map(venues.map((v) => [v, effectivePrices(row, v, pricing)]));
    for (const rv of venues) {
      const spec = RFQ_SPECS[rv];
      const rq = row.legs[rv].quote;
      const mark = positive4(rq.mark);
      if (!spec || mark == null || rq.ts < ctx.now - ctx.staleQuoteMs) continue;
      if (row.expiryTs - ctx.now < VENUE_SPECS[rv].tradingCutoffMs || rq.flags?.includes("wrapper_basis")) continue;
      const fee = ctx.fees[rv];
      if (!fee) continue;
      const feeCtx = { notional: spot ?? row.strike, underlying: row.underlying, kind: row.kind, strike: row.strike, tteDays: tau * 365 };
      const rfqFee = (side) => spec.takerFee === "zero" ? 0 : fee.perContract({ ...feeCtx, legPrice: mark, side });
      const rfqOrderFee = spec.takerFee === "zero" ? 0 : fee.perOrder;
      for (const sv of venues) {
        if (sv === rv) continue;
        const sspec = VENUE_SPECS[sv];
        if (sspec.quoteKind === "amm_synthetic" || sspec.quoteKind === "indicative") continue;
        const sq = row.legs[sv].quote;
        if (sq.flags?.some((f) => SCREEN_EXCLUDED.has(f))) continue;
        const se = eff.get(sv);
        const re = eff.get(rv);
        for (const rfqSide of ["buy", "sell"]) {
          if (rfqSide === "sell" && !VENUE_SPECS[rv].canSell(row.underlying)) continue;
          const screenEff = rfqSide === "buy" ? se.sellEff : se.buyEff;
          const screenPrice = positive4(rfqSide === "buy" ? sq.bid : sq.ask);
          if (screenEff == null || screenPrice == null) continue;
          const screenSize = sspec.sizeUnpublished ? null : (rfqSide === "buy" ? sq.bidSize : sq.askSize) ?? 0;
          if (screenSize === 0) continue;
          const [sellVenue, entry, shortMark, shortIv] = rfqSide === "buy" ? [sv, mark, screenPrice, sq.iv] : [rv, screenPrice, mark, rq.iv];
          const capitalUsdc = ctx.capitalBasis === "margin" && spot != null && spot > 0 ? pairCapitalUsd(sellVenue, entry, collateral, {
            underlying: row.underlying,
            kind: row.kind,
            spot,
            strike: row.strike,
            mark: shortMark,
            tauYears: tau,
            vol: shortIv ?? null
          }) : collateral;
          const ratio = usdtLevelRatio(rfqSide === "buy" ? rv : sv, sellVenue, row.underlying, ctx.usdtUsd);
          const gap = ratio != null && spot != null && spot > 0 && shortIv != null ? levelGapUsdc({ kind: row.kind, strike: row.strike, tauYears: tau, vol: shortIv, buyLevel: spot * ratio, sellLevel: spot }) : 0;
          const drag = capitalDragUsd(capitalUsdc, ctx.capitalBorrowRateApr, tau, ctx.capitalFreeDays) + gap;
          const f = rfqFee(rfqSide);
          const netAtMark = rfqSide === "buy" ? screenEff - (mark + f) - drag : mark - f - screenEff - drag;
          if (!(netAtMark > 0)) continue;
          const priceToBeat = rfqSide === "buy" ? screenEff - f - drag - minNet : screenEff + f + drag + minNet;
          const rfqScreen = rfqSide === "buy" ? re.buyEff : re.sellEff;
          const rfqBookSize = VENUE_SPECS[rv].sizeUnpublished ? null : (rfqSide === "buy" ? rq.askSize : rq.bidSize) ?? null;
          const clears = rfqScreen != null && (rfqSide === "buy" ? rfqScreen + drag <= screenEff : rfqScreen - drag >= screenEff);
          if (clears && (screenSize == null || (rfqBookSize ?? 0) >= screenSize)) continue;
          const tradeSize = Math.min(ctx.size, screenSize ?? ctx.size);
          const totalNet = netAtMark * tradeSize - (ctx.fees[sv]?.perOrder ?? 0) - rfqOrderFee;
          if (!(totalNet > 0)) continue;
          const minContracts = spec.minContracts(row.underlying);
          const minNotionalUsd = spec.minNotionalUsd ?? null;
          const meetsMinimum = minContracts == null && minNotionalUsd == null ? null : (minContracts == null || tradeSize >= minContracts) && (minNotionalUsd == null || tradeSize * (spot ?? row.strike) >= minNotionalUsd);
          out.push({
            pairKey: row.pairKey,
            underlying: row.underlying,
            expiryDate: row.expiryDate,
            expiryTs: row.expiryTs,
            strike: row.strike,
            kind: row.kind,
            rfqVenue: rv,
            rfqSide,
            screenVenue: sv,
            screenPrice,
            screenEff: round4(screenEff),
            screenSize,
            rfqBid: positive4(rq.bid),
            rfqAsk: positive4(rq.ask),
            rfqMark: mark,
            rfqBookSize,
            priceToBeat: round4(priceToBeat),
            roomVsMarkUsdc: round4(rfqSide === "buy" ? priceToBeat - mark : mark - priceToBeat),
            netAtMarkUsdc: round4(netAtMark),
            tradeSize,
            totalNetAtMarkUsdc: round4(totalNet, 2),
            capitalUsdc: round4(capitalUsdc, 2),
            minContracts,
            minNotionalUsd,
            meetsMinimum,
            reason: clears ? "size" : "price",
            access: spec.access
          });
        }
      }
    }
  }
  out.sort((a, b2) => b2.totalNetAtMarkUsdc - a.totalNetAtMarkUsdc);
  return out.slice(0, ctx.limit ?? 200);
}
function round4(v, dp = 4) {
  const k = 10 ** dp;
  return Math.round(v * k) / k;
}

// src/lastingWatch.ts
import { existsSync, readFileSync, writeFileSync } from "node:fs";
var INCIDENT_NOTE = {
  index_drift: "a leg's venue index is >0.5% off the other venues' \u2014 the gap closes when that index catches up",
  olive_iv: "Olive's AMM vol against a listed book",
  maker_quote: "one RFQ maker's quote \u2014 check it live, makers reprice after fills",
  book_outlier: "a book quote far from its own mark \u2014 check it is still there",
  book_gap: "cross-venue order books"
};
function incidentKind(p) {
  if (p.flags.includes("index_drift")) return "index_drift";
  if (p.buyVenue === "olive" || p.sellVenue === "olive") return "olive_iv";
  if (p.flags.includes("single_maker")) return "maker_quote";
  if (p.flags.includes("price_distortion")) return "book_outlier";
  return "book_gap";
}
function runPer1000(r) {
  return payPerThousand({ size: r.size, totalUsdc: r.honestUsdc, capitalPerContractUsdc: r.capitalPerContractUsdc, orderFeesUsdc: r.orderFeesUsdc });
}
function offVenue(r) {
  for (const venue of ["hypercall", "olive"]) {
    if (r.sellVenue === venue) return { venue, side: "sell" };
    if (r.buyVenue === venue) return { venue, side: "buy" };
  }
  return null;
}
function eventKey(r) {
  const off = offVenue(r);
  return off ? `${r.underlying}|${off.side}|${off.venue}` : `${r.underlying}|${r.buyVenue}|${r.sellVenue}`;
}
var ENDED_KEEP_MS = 24 * 36e5;
var ENDED_MAX = 500;
var DEFAULT_REALERT_MS = 60 * 6e4;
var EVENT_OUTPAY = 2;
var LastingWatch = class {
  constructor(cfg) {
    this.cfg = cfg;
  }
  cfg;
  runs = /* @__PURE__ */ new Map();
  ended = [];
  history = /* @__PURE__ */ new Map();
  events = /* @__PURE__ */ new Map();
  /** Something worth saving changed since the last `toJSON`. */
  dirty = false;
  get realertMs() {
    return this.cfg.realertMs ?? DEFAULT_REALERT_MS;
  }
  get minPer1000() {
    return this.cfg.minPer1000Usdc ?? 0;
  }
  qualifies(r) {
    const paysEnough = this.minPer1000 > 0 && (r.bestPer1000Usdc ?? 0) >= this.minPer1000;
    if (r.peakHonestUsdc < this.cfg.minUsdc && !paysEnough) return false;
    const age = r.lastSeenTs - r.startTs;
    const instant = this.cfg.instantUsdc ?? 0;
    if (instant > 0 && r.peakHonestUsdc >= instant && age > 0) return true;
    return age >= (r.kind === "maker_quote" ? Math.min(this.cfg.makerMinMs ?? this.cfg.minMs, this.cfg.minMs) : this.cfg.minMs);
  }
  /** Worth a notice on this cycle's values; unknown capital falls back to the total alone. */
  worthPosting(r) {
    if (this.minPer1000 <= 0) return true;
    const pays = runPer1000(r);
    return pays != null ? pays >= this.minPer1000 && r.honestUsdc >= (this.cfg.minNowUsdc ?? 0) : r.honestUsdc >= this.cfg.minUsdc;
  }
  /** Held back: the run's event was posted within realertMs, or its route was, and it does not outpay what was sent. */
  heldBack(r, ts) {
    const event = this.events.get(eventKey(r));
    const pays = runPer1000(r);
    if (event?.bestPer1000Usdc != null && pays != null && pays >= EVENT_OUTPAY * event.bestPer1000Usdc) return false;
    const routeTs = this.history.get(r.key)?.lastAlertTs;
    if (!r.alerted && routeTs != null && ts - routeTs < this.realertMs) {
      r.alerted = true;
      this.dirty = true;
    }
    return r.alerted || event != null && ts - event.lastAlertTs < this.realertMs;
  }
  noteBest(r) {
    if (r.honestUsdc >= (this.cfg.minNowUsdc ?? 0)) r.bestPer1000Usdc = Math.max(r.bestPer1000Usdc ?? 0, runPer1000(r) ?? 0);
  }
  /** Folds one cycle in; returns runs that qualified, are worth a notice now and are not held back (seen this cycle). */
  observe(signals, ts, moreRoutes) {
    const seen = /* @__PURE__ */ new Set();
    for (const s of signals) {
      const pairs = [
        { ...s, honestTotalNetUsdc: honestTotalNetUsdc(s), size: honestClipSize(s) },
        ...[...s.alternatives ?? [], ...moreRoutes?.get(s.pairKey) ?? []].map((a) => ({ ...a, size: a.maxExecutableSize }))
      ];
      for (const p of pairs) {
        if (classifyPair(p) !== "headline") continue;
        const key = `${s.pairKey}|${p.buyVenue}|${p.sellVenue}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const honest = p.honestTotalNetUsdc ?? 0;
        const kind = incidentKind(p);
        const r = this.runs.get(key);
        if (r && ts - r.lastSeenTs <= this.cfg.joinMs) {
          r.lastSeenTs = ts;
          r.honestUsdc = honest;
          r.netPerContractUsdc = p.netAfterCapitalUsdc;
          r.size = p.size;
          r.capitalPerContractUsdc = p.capitalUsdc ?? null;
          r.roiApyPct = p.roiApyPct ?? null;
          r.kind = kind;
          r.orderFeesUsdc = orderFeesUsdc(p);
          r.closingRiskUsdc = closingRiskUsdc(p, s.underlying);
          if (honest > r.peakHonestUsdc) {
            r.peakHonestUsdc = honest;
            r.peakSize = p.size;
            r.peakCapitalPerContractUsdc = p.capitalUsdc ?? null;
          }
          this.noteBest(r);
          if (r.recurrence > 0) this.dirty = true;
          continue;
        }
        if (r) this.close(r);
        const run = {
          key,
          pairKey: s.pairKey,
          underlying: s.underlying,
          buyVenue: p.buyVenue,
          sellVenue: p.sellVenue,
          kind,
          startTs: ts,
          lastSeenTs: ts,
          peakHonestUsdc: honest,
          honestUsdc: honest,
          netPerContractUsdc: p.netAfterCapitalUsdc,
          size: p.size,
          capitalPerContractUsdc: p.capitalUsdc ?? null,
          roiApyPct: p.roiApyPct ?? null,
          orderFeesUsdc: orderFeesUsdc(p),
          peakSize: p.size,
          peakCapitalPerContractUsdc: p.capitalUsdc ?? null,
          closingRiskUsdc: closingRiskUsdc(p, s.underlying),
          expiryTs: s.expiryTs,
          alerted: false,
          recurrence: 0
        };
        this.noteBest(run);
        this.runs.set(key, run);
      }
    }
    for (const r of [...this.runs.values()]) {
      if (ts - r.lastSeenTs > this.cfg.joinMs) {
        this.runs.delete(r.key);
        this.close(r);
      }
    }
    const due = [];
    for (const r of this.runs.values()) {
      if (!seen.has(r.key) || !this.qualifies(r)) continue;
      if (r.recurrence === 0) {
        const h = this.routeHistory(r.key, ts);
        h.qualifiedStarts.push(r.startTs);
        r.recurrence = h.qualifiedStarts.length;
        this.dirty = true;
      }
      const posted = r.alerted && (this.history.get(r.key)?.lastAlertTs ?? -Infinity) >= r.startTs;
      if (posted || !this.worthPosting(r) || this.heldBack(r, ts)) continue;
      due.push(r);
    }
    return due;
  }
  /** The route's history with entries older than 24 h dropped. */
  routeHistory(key, now) {
    const h = this.history.get(key) ?? { lastAlertTs: null, qualifiedStarts: [] };
    h.qualifiedStarts = h.qualifiedStarts.filter((t) => now - t <= ENDED_KEEP_MS);
    this.history.set(key, h);
    return h;
  }
  markAlerted(keys, ts = Date.now()) {
    for (const k of keys) {
      const r = this.runs.get(k);
      if (r) {
        r.alerted = true;
        const event = this.events.get(eventKey(r));
        const sent = event && ts - event.lastAlertTs < this.realertMs ? event.bestPer1000Usdc : null;
        const pays = runPer1000(r);
        this.events.set(eventKey(r), { lastAlertTs: ts, bestPer1000Usdc: sent != null && pays != null ? Math.max(sent, pays) : pays ?? sent });
      }
      this.routeHistory(k, ts).lastAlertTs = ts;
      this.dirty = true;
    }
  }
  close(r) {
    if (!this.qualifies(r)) return;
    this.ended.unshift({ ...r, endedTs: r.lastSeenTs });
    if (this.ended.length > ENDED_MAX) this.ended.length = ENDED_MAX;
    this.dirty = true;
  }
  /** Saveable state; clears `dirty`. Routes with nothing in the last 24 h are dropped. */
  toJSON(now = Date.now()) {
    this.dirty = false;
    for (const [k, h] of this.history) {
      h.qualifiedStarts = h.qualifiedStarts.filter((t) => now - t <= ENDED_KEEP_MS);
      if (h.qualifiedStarts.length === 0 && (h.lastAlertTs == null || now - h.lastAlertTs > ENDED_KEEP_MS)) this.history.delete(k);
    }
    for (const [k, e] of this.events) if (now - e.lastAlertTs > ENDED_KEEP_MS) this.events.delete(k);
    return {
      v: 1,
      runs: [...this.runs.values()],
      ended: this.ended.filter((e) => now - e.endedTs <= ENDED_KEEP_MS),
      history: [...this.history.entries()],
      events: [...this.events.entries()]
    };
  }
  /** Loads saved state. Runs last seen more than joinMs before the next cycle end on that cycle. */
  restore(state) {
    if (state?.v !== 1 || !Array.isArray(state.runs) || !Array.isArray(state.ended) || !Array.isArray(state.history)) return;
    this.runs = new Map(state.runs.map((r) => [r.key, { ...r, recurrence: r.recurrence ?? 0 }]));
    this.ended = state.ended.map((e) => ({ ...e, recurrence: e.recurrence ?? 0 }));
    this.history = new Map(state.history);
    this.events = new Map(Array.isArray(state.events) ? state.events : []);
  }
  snapshot(now) {
    this.ended = this.ended.filter((e) => now - e.endedTs <= ENDED_KEEP_MS);
    return {
      thresholds: this.cfg,
      open: [...this.runs.values()].filter((r) => this.qualifies(r)).sort((a, b2) => a.startTs - b2.startTs),
      ended: this.ended
    };
  }
};
var byPay = (a, b2) => (runPer1000(b2) ?? -Infinity) - (runPer1000(a) ?? -Infinity) || b2.honestUsdc - a.honestUsdc;
function groupIncidents(runs) {
  const by = /* @__PURE__ */ new Map();
  for (const r of runs) by.set(eventKey(r), [...by.get(eventKey(r)) ?? [], r]);
  return [...by.values()].map((g) => g.sort(byPay)).sort((a, b2) => byPay(a[0], b2[0])).map((g) => ({ kind: g[0].kind, underlying: g[0].underlying, runs: g }));
}
var minutes = (ms) => ms < 6e4 ? `${Math.max(1, Math.round(ms / 1e3))} s` : `${Math.round(ms / 6e4)} min`;
function loadLastingState(file) {
  try {
    if (!existsSync(file)) return null;
    const s = JSON.parse(readFileSync(file, "utf8"));
    return s?.v === 1 ? s : null;
  } catch (err) {
    console.warn("[lasting] ignoring unreadable state file:", err instanceof Error ? err.message : err);
    return null;
  }
}
function saveLastingState(file, state) {
  writeFileSync(file, JSON.stringify(state));
}
function capitalNote(perContract, size, apyPct) {
  const capital = perContract != null && size != null && size > 0 ? perContract * size : null;
  return (capital != null ? ` \xB7 $${capital.toFixed(0)} capital` : "") + (apyPct != null ? ` \xB7 APY ${apyPct.toFixed(0)}%` : "");
}
function closingRiskNote(perContract, size, totalUsdc) {
  if (perContract == null || size == null || !(size > 0)) return "";
  const risk = perContract * size;
  if (risk < 1) return "";
  return ` \xB7 closing-price risk \xB1${usd2(risk)}${totalUsdc != null && risk > totalUsdc ? " (more than the profit)" : ""}`;
}
var usd2 = (x) => `$${x.toLocaleString("en-US", x < 10 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 })}`;
var label = (v) => VENUE_SPECS[v]?.label ?? v;
function untilExpiry(ms) {
  const d = ms / 864e5;
  return d < 1 ? `${Math.max(1, Math.round(d * 24))} h` : `${d < 10 ? d.toFixed(1) : d.toFixed(0)} d`;
}
function formatRun(r, now, withRoute) {
  const capital = r.capitalPerContractUsdc != null && r.size != null ? r.capitalPerContractUsdc * r.size : null;
  const pct = capital != null && capital > 0 ? r.honestUsdc / capital * 100 : null;
  const per1000 = runPer1000(r);
  return `\u2022 ${r.pairKey}${withRoute ? ` \xB7 ${label(r.buyVenue)} \u2192 ${label(r.sellVenue)}` : ""}: ${usd2(r.honestUsdc)}` + (capital != null && pct != null ? ` on ${usd2(capital)} (${pct.toFixed(pct < 1 ? 2 : 1)}%)` : "") + (capital != null && capital > 1e3 && per1000 != null ? ` = ${usd2(per1000)} per $1,000` : "") + ` \xB7 open ${minutes(now - r.startTs)}` + (r.expiryTs != null && r.expiryTs > now ? ` \xB7 expires in ${untilExpiry(r.expiryTs - now)}` : "") + closingRiskNote(r.closingRiskUsdc, r.size, r.honestUsdc) + (r.recurrence > 1 ? ` \xB7 \u21BB run ${r.recurrence} in 24 h` : "");
}
function formatIncident(g, now) {
  const byContract = /* @__PURE__ */ new Map();
  for (const r of g.runs) if (!byContract.has(r.pairKey)) byContract.set(r.pairKey, r);
  const rows = [...byContract.values()];
  const first = g.runs[0];
  const oneRoute = g.runs.every((r) => r.buyVenue === first.buyVenue && r.sellVenue === first.sellVenue);
  const off = offVenue(first);
  const title = oneRoute || off == null ? `buy ${label(first.buyVenue)} \u2192 sell ${label(first.sellVenue)}` : off.side === "sell" ? `sell to ${label(off.venue)}` : `buy from ${label(off.venue)}`;
  return [
    `\u23F3 LASTING GAP \u2014 ${g.underlying} \xB7 ${title}`,
    ...rows.slice(0, 3).map((r) => formatRun(r, now, !oneRoute)),
    ...rows.length > 3 ? [`+ ${rows.length - 3} more contracts`] : [],
    `why: ${INCIDENT_NOTE[g.kind]}`
  ].join("\n");
}

// src/scheduler.ts
var LASTING_MAX_PER_CYCLE = 4;
var LASTING_SAVE_MS = 6e4;
function toLiteRows(rows, pricing) {
  return rows.map((r) => ({
    pairKey: r.pairKey,
    underlying: r.underlying,
    expiryTs: r.expiryTs,
    expiryDate: r.expiryDate,
    strike: r.strike,
    kind: r.kind,
    matchType: r.matchType,
    venues: Object.fromEntries(
      Object.entries(r.legs).map(([v, leg]) => {
        const base = { iv: leg?.quote?.iv ?? null, bid: leg?.quote?.bid ?? null, ask: leg?.quote?.ask ?? null, mark: leg?.quote?.mark ?? null };
        if (!pricing) return [v, base];
        const eff = effectivePrices(r, v, { ...pricing, spot: pricing.spots[r.underlying] ?? null });
        return [
          v,
          {
            ...base,
            buyEff: eff.buyEff != null ? Math.round(eff.buyEff * 1e4) / 1e4 : null,
            sellEff: eff.sellEff != null ? Math.round(eff.sellEff * 1e4) / 1e4 : null,
            askSize: leg?.quote?.askSize ?? null,
            bidSize: leg?.quote?.bidSize ?? null,
            ...eff.flags.length > 0 ? { flags: eff.flags } : {}
          }
        ];
      })
    ),
    note: r.legs.olive?.note,
    unmatchedReason: r.unmatchedReason
  }));
}
async function toLiteRowsYielding(rows, pricing, yieldFn, chunk = 2e3) {
  const out = [];
  for (let i = 0; i < rows.length; i += chunk) {
    if (i > 0) await yieldFn();
    out.push(...toLiteRows(rows.slice(i, i + chunk), pricing));
  }
  return out;
}
function reuseResult(r, now, staleQuoteMs) {
  const rows = new Map(r.rows.map((row) => [row.pairKey, row]));
  for (const s of r.signals) {
    if (s.flags.includes("stale")) continue;
    const row = rows.get(s.pairKey);
    const aged = [s.buyVenue, s.sellVenue].some((v) => {
      if (v == null || VENUE_SPECS[v].quoteKind === "amm_synthetic") return false;
      const ts = row?.legs[v]?.quote?.ts;
      return ts != null && ts < now - staleQuoteMs;
    });
    if (!aged) continue;
    s.flags = [...s.flags, "stale"];
    s.isOpportunity = false;
  }
  return r;
}
var EARLY_CYCLE_COOLDOWN_MS = 3e4;
var PERSIST_FULL_INTERVAL_MS = 10 * 6e4;
var PERSIST_INTERESTING_INTERVAL_MS = 6e4;
var PERSIST_HARD_FLOOR_MS = 60 * 6e4;
function burstSignature(s) {
  return [
    Math.round((s.ivSpreadVols ?? 0) * 5),
    // 0.2-vol chart resolution
    s.isOpportunity ? 1 : 0,
    s.isProfitable ? 1 : 0,
    Math.round((s.totalNetUsdc ?? 0) * 5),
    s.flags.join(",")
  ].join("|");
}
var PRUNE_FIRST_DELAY_MS = 2 * 6e4;
var PRUNE_INTERVAL_MS = 60 * 6e4;
var Orchestrator = class extends EventEmitter2 {
  constructor(cfg, derive, olive, storage, alerter, extraVenues = [], listingWatch, usdtRate) {
    super();
    this.cfg = cfg;
    this.derive = derive;
    this.olive = olive;
    this.storage = storage;
    this.alerter = alerter;
    this.extraVenues = extraVenues;
    this.listingWatch = listingWatch;
    this.usdtRate = usdtRate;
    this.episodes = new EpisodeTracker(storage);
    this.lasting = new LastingWatch({
      minMs: cfg.lastingAlertMinMs ?? 5 * 6e4,
      minUsdc: cfg.lastingAlertMinUsdc ?? 25,
      joinMs: flickerGapMs(cfg.pollIntervalMs),
      realertMs: cfg.lastingRealertMs,
      makerMinMs: cfg.lastingMakerMinMs,
      instantUsdc: cfg.lastingInstantUsdc,
      minPer1000Usdc: cfg.lastingMinPer1000Usdc,
      minNowUsdc: cfg.lastingMinNowUsdc
    });
    const saved = cfg.lastingStateFile ? loadLastingState(cfg.lastingStateFile) : null;
    if (saved) this.lasting.restore(saved);
    this.priceAlerts = new PriceAlertWatcher(cfg.priceAlerts ?? [], cfg.priceAlertRearmPct ?? 0.01);
    this.quietLane = new QuietLane(
      cfg.quietPollEvery ?? 1,
      cfg.quietHoldMs ?? 24 * 60 * 6e4,
      new Set((cfg.priceAlerts ?? []).map((r) => r.underlying)),
      Date.now() + (cfg.quietWarmupMs ?? 5 * 6e4)
    );
    if (this.quietLane.enabled) {
      try {
        for (const { underlying, lastTs } of storage.lastEpisodeByUnderlying?.(Date.now() - (cfg.quietHoldMs ?? 24 * 60 * 6e4)) ?? []) {
          this.quietLane.seed(underlying, lastTs);
        }
      } catch (err) {
        console.warn("[scheduler] quiet lane seed failed:", err instanceof Error ? err.message : err);
      }
    }
    this.volPinnedAt = Object.keys(cfg.oliveVolOverrides).length > 0 ? Date.now() : null;
  }
  cfg;
  derive;
  olive;
  storage;
  alerter;
  extraVenues;
  listingWatch;
  usdtRate;
  latest = null;
  /** Full-detail rows (quotes, greeks) keyed by pair — served via /api/pair. */
  fullRows = /* @__PURE__ */ new Map();
  busy = false;
  /** Synchronous time of each post-read cycle step, last cycle (ms) — /api/health `runtime.cycleStepsMs`. */
  lastCycleSteps = {};
  venueChains = new LatestChains();
  timer = null;
  running = false;
  pruneTimer = null;
  episodes;
  lasting;
  priceAlerts;
  quietLane;
  /** Each underlying's last full result: a slow-lane cycle reuses it (quietLane.ts). */
  lastResults = /* @__PURE__ */ new Map();
  volPinnedAt;
  /** Process start — episodes are only measured while the process runs. */
  startedAt = null;
  start() {
    this.running = true;
    this.startedAt = Date.now();
    void this.loop();
    this.schedulePrune(PRUNE_FIRST_DELAY_MS);
    this.watchRealtime();
  }
  /**
   * Self-chaining cadence: the next cycle is scheduled from when this one
   * STARTED, never overlapping. setInterval dropped every tick that landed
   * while a cycle was still busy — a 15.2 s cycle on a 15 s interval ran
   * every 30 s.
   */
  async loop() {
    const t0 = Date.now();
    try {
      await this.runOnce();
    } catch (err) {
      console.warn("[scheduler] cycle failed:", err instanceof Error ? err.message : err);
    }
    if (!this.running) return;
    const delay = Math.max(0, this.cfg.pollIntervalMs - (Date.now() - t0));
    this.timer = setTimeout(() => void this.loop(), delay);
  }
  /**
   * History prune: first a couple of minutes after start, then hourly, in slices (historyPrune.ts). Counting
   * the first hour from start meant a server restarting more often than hourly never pruned at all (2026-12-21:
   * 141 restarts in 20 h, the signals table 18 h past its retention).
   */
  schedulePrune(delayMs) {
    this.pruneTimer = setTimeout(() => {
      const cutoff = Date.now() - this.cfg.historyRetentionDays * 864e5;
      void pruneHistory(this.storage, cutoff, { stopped: () => !this.running }).then((r) => {
        if (r.deleted > 0) console.log(`[scheduler] pruned ${r.deleted} signals in ${r.slices} slices, ${(r.ms / 1e3).toFixed(1)}s`);
      }).catch((err) => console.warn("[scheduler] prune failed:", err instanceof Error ? err.message : err)).finally(() => {
        if (this.running) this.schedulePrune(PRUNE_INTERVAL_MS);
      });
    }, delayMs);
    this.pruneTimer.unref?.();
  }
  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.pruneTimer) clearTimeout(this.pruneTimer);
    this.timer = null;
    this.pruneTimer = null;
    this.spotUnsub?.();
    this.spotUnsub = null;
    try {
      this.episodes.flush();
    } catch (err) {
      console.warn("[scheduler] episode flush failed:", err instanceof Error ? err.message : err);
    }
    this.saveLasting(Date.now(), true);
  }
  /**
   * Re-price early when the realtime Olive spot jumps away from the price the
   * last cycle priced at (AMM quotes move with spot immediately; a ≥1% gap
   * makes the cycle's premiums materially stale). Rate-limited by cooldown;
   * runOnce's busy-guard prevents pile-ups.
   */
  watchRealtime() {
    if (this.cfg.oliveRealtimeSpotTriggerPct <= 0) return;
    const trigger = this.cfg.oliveRealtimeSpotTriggerPct / 100;
    this.spotUnsub = this.olive.onSpot(({ asset, price }) => {
      if (this.busy) return;
      const anchor = this.lastCycleSpots.get(asset);
      if (anchor == null || anchor <= 0) return;
      const move = Math.abs(price - anchor) / anchor;
      const sinceCycle = Date.now() - (this.latest?.ts ?? 0);
      if (move < trigger) return;
      if (Date.now() - this.lastEarlyCycleMs < EARLY_CYCLE_COOLDOWN_MS || sinceCycle < 5e3) return;
      this.lastEarlyCycleMs = Date.now();
      console.log(
        `[scheduler] ${asset} moved ${(move * 100).toFixed(2)}% since last cycle (${anchor.toFixed(2)} \u2192 ${price.toFixed(2)}) \u2014 early re-price`
      );
      void this.runOnce();
    });
  }
  spotUnsub = null;
  lastCycleSpots = /* @__PURE__ */ new Map();
  lastEarlyCycleMs = 0;
  lastFullPersistMs = 0;
  lastInterestingPersistMs = 0;
  lastBurstByPair = /* @__PURE__ */ new Map();
  async runOnce() {
    if (this.busy) return;
    this.busy = true;
    const t0 = Date.now();
    try {
      const rate = this.usdtRate?.refresh();
      if (this.usdtRate?.latest() == null) await rate;
      const now = Date.now();
      const reading = this.quietLane.plan(this.cfg.underlyings, now, (u) => this.lastResults.has(u));
      const results = await Promise.all(
        this.cfg.underlyings.map(async (u) => {
          if (!reading.has(u)) return reuseResult(this.lastResults.get(u), now, this.staleQuoteMs());
          const quiet = this.quietLane.quiet([u], now).length > 0;
          const r = await this.processUnderlying(u, now, quiet).catch((err) => {
            console.error(`[scheduler] cycle for ${u} failed:`, err);
            return null;
          });
          if (r) {
            this.lastResults.set(u, r);
            this.quietLane.observe(u, underlyingActive(r.signals, r.parity), now);
          } else this.lastResults.delete(u);
          return r;
        })
      );
      const allRows = [];
      const allSignals = [];
      const allParity = [];
      const spots = {};
      const oliveCaveats = /* @__PURE__ */ new Set();
      const moreRoutes = /* @__PURE__ */ new Map();
      for (const r of results) {
        if (!r) continue;
        allRows.push(...r.rows);
        for (const { moreRoutes: more, ...s } of r.signals) {
          if (more?.length) moreRoutes.set(s.pairKey, more);
          allSignals.push(s);
        }
        allParity.push(...r.parity);
        spots[r.underlying] = r.spot;
        for (const c of r.oliveCaveats) oliveCaveats.add(c);
      }
      const steps = { underlyings: Date.now() - t0 };
      const timed = (name, fn) => {
        const s = performance.now();
        try {
          return fn();
        } finally {
          steps[name] = Math.round((steps[name] ?? 0) + performance.now() - s);
        }
      };
      const health = {
        venues: {
          derive: this.derive.getHealth(),
          olive: this.olive.getHealth(),
          ...Object.fromEntries(this.extraVenues.map((v) => [v.venue, v.getHealth()]))
        },
        serverTime: Date.now(),
        pollIntervalMs: this.cfg.pollIntervalMs,
        lastCycleMs: now,
        lastCycleDurationMs: Date.now() - t0
      };
      for (const [u, s] of Object.entries(spots)) {
        if (s != null) this.lastCycleSpots.set(u, s);
      }
      await yieldToEventLoop();
      try {
        const persistAll = now - this.lastFullPersistMs >= PERSIST_FULL_INTERVAL_MS;
        if (persistAll) this.lastFullPersistMs = now;
        const persistInteresting = persistAll || now - this.lastInterestingPersistMs >= PERSIST_INTERESTING_INTERVAL_MS;
        if (persistInteresting) this.lastInterestingPersistMs = now;
        const ivsByPair = new Map(
          allRows.map((r) => [
            r.pairKey,
            Object.fromEntries(Object.entries(r.legs).map(([v, leg]) => [v, leg?.quote?.iv ?? null]))
          ])
        );
        const toRecord = (s) => ({
          ts: s.ts,
          pairKey: s.pairKey,
          underlying: s.underlying,
          spreadVols: s.ivSpreadVols,
          spreadBps: s.ivSpreadBps,
          deriveIv: ivsByPair.get(s.pairKey)?.derive ?? null,
          oliveIv: ivsByPair.get(s.pairKey)?.olive ?? null,
          ivs: ivsByPair.get(s.pairKey) ?? {},
          buyVenue: s.buyVenue,
          sellVenue: s.sellVenue,
          edgeUsdc: s.edgeUsdc,
          netAfterCapitalUsdc: s.netAfterCapitalUsdc,
          totalNetUsdc: s.totalNetUsdc,
          roiApyPct: s.roiApyPct,
          maxSize: s.maxExecutableSize,
          costsUsdc: s.costsUsdc,
          score: s.score,
          isOpportunity: s.isOpportunity,
          isProfitable: s.isProfitable,
          flags: s.flags.join(",")
        });
        const toPersist = [];
        for (const s of allSignals) {
          const worthy = isPersistWorthy(s);
          if (!persistInteresting && !persistAll) continue;
          if (!worthy && !persistAll) continue;
          if (worthy && !s.isProfitable && now - (this.lastBurstByPair.get(s.pairKey)?.ts ?? 0) < 2 * PERSIST_INTERESTING_INTERVAL_MS) {
            continue;
          }
          const sig = burstSignature(s);
          const prev = this.lastBurstByPair.get(s.pairKey);
          if (prev && prev.sig === sig && now - prev.ts < (worthy ? PERSIST_FULL_INTERVAL_MS : PERSIST_HARD_FLOOR_MS)) {
            continue;
          }
          this.lastBurstByPair.set(s.pairKey, { sig, ts: now });
          toPersist.push(s);
        }
        if (persistAll) {
          for (const [key, entry] of this.lastBurstByPair) {
            if (now - entry.ts > 2 * PERSIST_HARD_FLOOR_MS) this.lastBurstByPair.delete(key);
          }
        }
        timed("persist", () => this.storage.recordSignals(toPersist.map(toRecord)));
        timed("persist", () => this.storage.upsertHealth(Object.values(health.venues).filter((h) => h != null)));
      } catch (err) {
        console.warn("[scheduler] persistence failed:", err instanceof Error ? err.message : err);
      }
      await yieldToEventLoop();
      try {
        timed("episodes", () => this.episodes.observe(allSignals, now, allParity, moreRoutes));
      } catch (err) {
        console.warn("[scheduler] episode tracking failed:", err instanceof Error ? err.message : err);
      }
      let lastingDue = [];
      try {
        lastingDue = timed("lasting", () => this.lasting.observe(allSignals, now, moreRoutes));
      } catch (err) {
        console.warn("[scheduler] lasting watch failed:", err instanceof Error ? err.message : err);
      }
      timed("lasting", () => this.saveLasting(now));
      await yieldToEventLoop();
      let sliceStart = performance.now();
      let payloadMs = 0;
      this.fullRows = new Map(allRows.map((r) => [r.pairKey, r]));
      const liteRows = await toLiteRowsYielding(
        allRows,
        { fees: feeModels(this.feeConfig()), spots, now, staleQuoteMs: this.staleQuoteMs() },
        async () => {
          payloadMs += performance.now() - sliceStart;
          await yieldToEventLoop();
          sliceStart = performance.now();
        }
      );
      const payload = {
        ts: Date.now(),
        durationMs: Date.now() - t0,
        rows: liteRows,
        signals: allSignals,
        parity: allParity,
        health,
        spots,
        realtime: this.olive.getRealtimeHealth(),
        oliveCaveats: [...oliveCaveats],
        config: {
          ivSpreadThresholdVols: this.cfg.ivSpreadThresholdVols,
          pollIntervalMs: this.cfg.pollIntervalMs,
          underlyings: this.cfg.underlyings,
          fees: {
            deriveTakerFeeBps: this.cfg.deriveTakerFeeBps,
            oliveFee: `min(${this.cfg.oliveFeeNotionalBps} bps notional, ${this.cfg.oliveFeePremiumPct}% premium)`,
            solanaFeeUsdc: this.cfg.solanaFeeUsdc,
            capitalBorrowRateApr: this.cfg.capitalBorrowRateApr,
            capitalFreeDays: this.cfg.capitalFreeDays,
            capitalBasis: this.cfg.capitalBasis,
            hypercallFeeBps: this.cfg.hypercallFeeBps
          },
          usdtUsd: this.usdtRate?.latest() ?? null,
          volPinnedAt: this.olive.isVolLive() ? null : this.volPinnedAt
        }
      };
      steps.payload = Math.round(payloadMs + performance.now() - sliceStart);
      this.latest = payload;
      timed("broadcast", () => this.emit("cycle", payload));
      this.lastCycleSteps = steps;
      await yieldToEventLoop();
      if (this.alerter) void this.alerter.process(allSignals, this.fullRows);
      if (this.alerter) void this.sendPriceAlerts(spots);
      if (this.alerter && this.cfg.lastingAlertsEnabled && lastingDue.length > 0) void this.sendLastingAlerts(lastingDue, now);
      if (this.listingWatch) {
        void this.listingWatch.observeCycle(allRows, now, this.staleQuoteMs(), feeModels(this.feeConfig())).catch((err) => {
          console.warn("[scheduler] listing watch failed:", err instanceof Error ? err.message : err);
        });
      }
    } finally {
      this.busy = false;
    }
  }
  /** One notice per incident (at most LASTING_MAX_PER_CYCLE a cycle); a run stays due until its notice is delivered. */
  async sendLastingAlerts(due, now) {
    for (const g of groupIncidents(due).slice(0, LASTING_MAX_PER_CYCLE)) {
      if (await this.alerter.notify(formatIncident(g, now))) this.lasting.markAlerted(g.runs.map((r) => r.key), now);
    }
  }
  lastingSavedAt = 0;
  /** Saves the lasting lane's state when it changed, at most once a LASTING_SAVE_MS (always on stop). */
  saveLasting(now, force = false) {
    const file = this.cfg.lastingStateFile;
    if (!file || !this.lasting.dirty || !force && now - this.lastingSavedAt < LASTING_SAVE_MS) return;
    try {
      saveLastingState(file, this.lasting.toJSON(now));
      this.lastingSavedAt = now;
    } catch (err) {
      console.warn("[scheduler] lasting state save failed:", err instanceof Error ? err.message : err);
    }
  }
  /** Price-level notices for this cycle's spots; a level stays armed until a notice is delivered. */
  async sendPriceAlerts(spots) {
    for (const hit of this.priceAlerts.due(spots)) {
      if (await this.alerter.notify(formatPriceAlert(hit))) this.priceAlerts.markFired(hit.key);
    }
  }
  staleQuoteMs() {
    return Math.max(6e4, this.cfg.pollIntervalMs * 3);
  }
  feeConfig() {
    const ethUsd = this.latest?.spots?.ETH ?? null;
    return {
      deriveTakerFeeBps: this.cfg.deriveTakerFeeBps,
      oliveFeeNotionalBps: this.cfg.oliveFeeNotionalBps,
      oliveFeePremiumPct: this.cfg.oliveFeePremiumPct,
      solanaFeeUsdc: this.cfg.solanaFeeUsdc,
      callputExecutionFeeUsdc: ethUsd != null && ethUsd > 0 ? this.cfg.callputExecutionFeeEth * ethUsd : void 0,
      hypercallFeeBps: this.cfg.hypercallFeeBps
    };
  }
  /** What pricing a leg outside the engine needs, as the last cycle had it (rfqFlips.ts). */
  pricing() {
    return { fees: feeModels(this.feeConfig()), spots: this.latest?.spots ?? {}, staleQuoteMs: this.staleQuoteMs() };
  }
  rfqCache = [];
  /** Manual-RFQ candidates (rfqCandidates.ts, row 125) on the last cycle's rows: computed on request, cached per cycle. */
  rfqCandidates(underlying, size) {
    const ts = this.latest?.ts ?? null;
    if (ts == null) return { ts, candidates: [] };
    const key = `${underlying ?? "*"}|${size}`;
    this.rfqCache = this.rfqCache.filter((c) => c.ts === ts);
    const hit = this.rfqCache.find((c) => c.key === key);
    if (hit) return { ts, candidates: hit.out };
    const rows = [...this.fullRows.values()].filter((r) => underlying == null || r.underlying === underlying);
    const out = findRfqCandidates(rows, {
      fees: feeModels(this.feeConfig()),
      spots: this.latest?.spots ?? {},
      now: Date.now(),
      staleQuoteMs: this.staleQuoteMs(),
      capitalBorrowRateApr: this.cfg.capitalBorrowRateApr,
      capitalFreeDays: this.cfg.capitalFreeDays,
      capitalBasis: this.cfg.capitalBasis ?? "margin",
      usdtUsd: this.usdtRate?.latest() ?? null,
      size
    });
    this.rfqCache.push({ ts, key, out });
    if (this.rfqCache.length > 20) this.rfqCache.shift();
    return { ts, candidates: out };
  }
  legIndex = null;
  legs() {
    const ts = this.latest?.ts ?? -1;
    if (this.legIndex?.ts === ts) return this.legIndex;
    const byLeg = /* @__PURE__ */ new Map();
    const byVenue = /* @__PURE__ */ new Map();
    for (const r of this.fullRows.values()) {
      for (const [v, leg] of Object.entries(r.legs)) {
        if (!leg?.instrumentId || leg.strikeOffset || leg.expiryOffsetDays) continue;
        byLeg.set(`${v}|${leg.instrumentId}`, r.pairKey);
        let set = byVenue.get(v);
        if (!set) byVenue.set(v, set = /* @__PURE__ */ new Set());
        set.add(r.underlying);
      }
    }
    this.legIndex = { ts, byLeg, byVenue };
    return this.legIndex;
  }
  /** The contract a venue instrument was matched to in the last cycle (rfqPrints.ts). */
  pairKeyFor(venue, instrumentId) {
    return this.legs().byLeg.get(`${venue}|${instrumentId}`) ?? null;
  }
  /** Underlyings with a leg on the venue in the last cycle. */
  venueUnderlyings(venue) {
    return [...this.legs().byVenue.get(venue) ?? []];
  }
  /** Underlyings in the slow lane now (quietLane.ts) — /api/health `runtime.quietUnderlyings`. */
  quietUnderlyings() {
    return this.quietLane.quiet(this.cfg.underlyings, Date.now());
  }
  async processUnderlying(underlying, now, quiet = false) {
    const rows = [];
    const signals = [];
    const oliveCaveats = [];
    const deriveRead = this.derive.getInstruments(underlying).catch((err) => {
      console.warn(`[scheduler] Derive instruments ${underlying} failed:`, err instanceof Error ? err.message : err);
      return [];
    }).then(async (instruments2) => {
      const expiryDates = [...new Set(instruments2.map((i) => i.expiryDate))].sort();
      const limited2 = this.cfg.deriveMaxExpiries > 0 ? expiryDates.slice(0, this.cfg.deriveMaxExpiries) : expiryDates;
      const perExpiry2 = await Promise.all(
        limited2.map(
          (expiryDate) => this.derive.getTickers(underlying, expiryDate).catch((err) => {
            console.warn(`[scheduler] Derive tickers ${underlying} ${expiryDate} failed:`, err instanceof Error ? err.message : err);
            return [];
          })
        )
      );
      return { instruments: instruments2, limited: limited2, perExpiry: perExpiry2 };
    });
    const [{ instruments, limited, perExpiry }, oliveState, extraChains, futures] = await Promise.all([
      deriveRead,
      this.olive.getMarketState(underlying).catch((err) => {
        console.warn(`[scheduler] Olive state ${underlying} failed:`, err instanceof Error ? err.message : err);
        return null;
      }),
      // A failing or slow extra venue only empties its own chain for this cycle.
      Promise.all(
        this.extraVenues.map(async (v) => {
          const getChain = v.getChain?.bind(v);
          const chain = await (getChain ? this.venueChains.read(
            `${v.venue}|${underlying}`,
            () => withDeadline(getChain(underlying), this.cfg.venueChainTimeoutMs ?? 12e3, `${v.venue} chain ${underlying}`),
            deriveRead,
            // A slow-lane underlying was last read `quietPollEvery` cycles ago: that chain may stand in.
            this.cfg.pollIntervalMs * (quiet ? (this.cfg.quietPollEvery ?? 1) + 1 : 2)
          ) : Promise.resolve(void 0)).catch((err) => {
            console.warn(`[scheduler] ${v.venue} chain ${underlying} failed:`, err instanceof Error ? err.message : err);
            return null;
          });
          return { venue: v.venue, instruments: chain?.instruments ?? [], quotes: new Map((chain?.quotes ?? []).map((q) => [q.instrumentId, q])) };
        })
      ),
      Promise.all(
        this.extraVenues.map(
          (v) => (v.getFutures?.(underlying) ?? Promise.resolve([])).catch((err) => {
            console.warn(`[scheduler] ${v.venue} futures ${underlying} failed:`, err instanceof Error ? err.message : err);
            return [];
          })
        )
      ).then((lists) => lists.flat())
    ]);
    oliveCaveats.push(...oliveState?.caveats ?? []);
    await yieldToEventLoop();
    for (const c of extraChains) {
      if (!this.cfg.referenceVenues.includes(c.venue)) continue;
      for (const q of c.quotes.values()) q.flags = [.../* @__PURE__ */ new Set([...q.flags ?? [], "reference_venue"])];
    }
    if (instruments.length === 0 && extraChains.every((c) => c.instruments.length === 0)) {
      return { underlying, rows, signals, parity: [], spot: null, oliveCaveats };
    }
    const quotes = /* @__PURE__ */ new Map();
    for (const qs of perExpiry) for (const q of qs) quotes.set(q.instrumentId, q);
    let spot = null;
    for (const q of [...quotes.values(), ...extraChains.flatMap((c) => [...c.quotes.values()])]) {
      if (q.indexPrice != null) {
        spot = q.indexPrice;
        break;
      }
    }
    if (spot == null && oliveState?.spot != null) spot = oliveState.spot;
    if (oliveState && spot != null) {
      const usingStaleOracle = oliveState.caveats?.includes("spot_from_stale_onchain_oracle") ?? false;
      if (oliveState.spot == null || usingStaleOracle) {
        oliveState.spot = spot;
        oliveState.caveats = [
          ...new Set(
            (oliveState.caveats ?? []).filter((c) => c !== "spot_from_stale_onchain_oracle").concat("spot_from_derive_index")
          )
        ];
        const idx = oliveCaveats.indexOf("spot_from_stale_onchain_oracle");
        if (idx >= 0) oliveCaveats.splice(idx, 1);
        oliveCaveats.push("spot_from_derive_index");
      }
    }
    const wrapped = isOliveWrapper(this.cfg.oliveSymbolMap, underlying);
    const hedgeSpot = wrapped ? wrapperHedgeSpot(quotes, extraChains) : null;
    const wrapRatio = wrapped && hedgeSpot != null && oliveState?.spot != null ? oliveState.spot / hedgeSpot : null;
    const matched = matchChain({
      now,
      underlying,
      chains: [{ venue: "derive", instruments: instruments.filter((i) => limited.includes(i.expiryDate)), quotes }, ...extraChains],
      synthesizers: [
        {
          venue: "olive",
          maxTenorMs: this.cfg.oliveMaxTenorDays * 864e5,
          quote: (strike, expiryTs, kind) => wrapped ? wrapperAmmQuote(wrapRatio, strike, (k) => this.olive.getAmmQuote(underlying, k, expiryTs, kind, now, oliveState)) : this.olive.getAmmQuote(underlying, strike, expiryTs, kind, now, oliveState)
        }
      ],
      config: {
        expiryToleranceMs: this.cfg.matchExpiryToleranceDays * 864e5,
        maxStrikeRelDist: this.cfg.matchMaxStrikeRelDist
      }
    });
    const matchedByKey = new Map(matched.map((r) => [r.pairKey, r]));
    for (const [pairKey, byVenue] of surfaceFlags(matched, now)) {
      const row = matchedByKey.get(pairKey);
      for (const [v, flags] of byVenue) {
        const leg = row?.legs[v];
        if (leg?.quote) leg.quote = { ...leg.quote, flags: [...leg.quote.flags ?? [], ...flags] };
      }
    }
    rows.push(...matched);
    const signalCfg = {
      ivSpreadThresholdVols: this.cfg.ivSpreadThresholdVols,
      minBookSize: this.cfg.minBookSize,
      maxRelBookWidth: this.cfg.maxRelBookWidth,
      nearExpiryDays: this.cfg.nearExpiryDays,
      staleQuoteMs: this.staleQuoteMs(),
      ...this.feeConfig(),
      capitalBorrowRateApr: this.cfg.capitalBorrowRateApr,
      capitalFreeDays: this.cfg.capitalFreeDays,
      capitalBasis: this.cfg.capitalBasis,
      usdtUsd: this.usdtRate?.latest() ?? null,
      // Live pool capacity from the market file wins; config pins are the fallback.
      poolLiquidityUsdByAsset: (() => {
        const map = { ...this.cfg.olivePoolLiquidityUsd };
        const live = oliveState ? this.olive.getCachedLiquidity?.(underlying) : null;
        if (live != null) map[underlying] = live;
        return map;
      })(),
      // Per-custody free balances (calls: underlying, puts: USDC) — the
      // real per-kind caps; absent when the market file is unreachable.
      poolCustodyByAsset: (() => {
        const cap = oliveState ? this.olive.getCachedCapacity(underlying) : null;
        return cap ? { [underlying]: cap } : {};
      })()
    };
    const spots = { [underlying]: spot };
    await yieldToEventLoop();
    let computed = await computeSignalsYielding(matched, signalCfg, now, spots, yieldToEventLoop);
    const enrichers = this.extraVenues.filter((v) => v.enrichQuotes);
    if (enrichers.length > 0) {
      const rowsByKey = new Map(matched.map((r) => [r.pairKey, r]));
      const touched = /* @__PURE__ */ new Set();
      for (const v of enrichers) {
        const candidates2 = computed.flatMap((s) => [s, ...s.alternatives ?? [], ...s.moreRoutes ?? []].map((p) => ({ s, p }))).filter(({ p }) => (p.buyVenue === v.venue || p.sellVenue === v.venue) && (p.netAfterCapitalUsdc ?? 0) > 0).filter(({ p }) => !p.flags.includes("direction_limited")).filter(({ p }) => !p.flags.some((fl) => fl !== "reference_venue" && fl !== "thin_book" && HEADLINE_BLOCKING_FLAGS.has(fl))).sort((a, b2) => (b2.p.netAfterCapitalUsdc ?? 0) - (a.p.netAfterCapitalUsdc ?? 0));
        const quotes2 = [...new Set(candidates2.map(({ s }) => s.pairKey))].map((k) => rowsByKey.get(k)?.legs[v.venue]?.quote).filter((q) => q != null && q.bidSize == null && q.askSize == null);
        if (quotes2.length === 0) continue;
        const enriched = await v.enrichQuotes(quotes2).catch(() => quotes2);
        const byId = new Map(enriched.map((q) => [q.instrumentId, q]));
        for (const row of matched) {
          const leg = row.legs[v.venue];
          const q = leg?.quote ? byId.get(leg.quote.instrumentId) : void 0;
          if (leg && q && q !== leg.quote) {
            leg.quote = q;
            touched.add(row.pairKey);
          }
        }
      }
      if (touched.size > 0) {
        const repriced = new Map(computeSignals(matched.filter((r) => touched.has(r.pairKey)), signalCfg, now, spots).map((s) => [s.pairKey, s]));
        computed = computed.flatMap((s) => touched.has(s.pairKey) ? repriced.has(s.pairKey) ? [repriced.get(s.pairKey)] : [] : [s]);
      }
    }
    signals.push(...underlyingFlags(computed, underlying, now, this.cfg));
    const parity = futures.length > 0 ? computeParity(matched, futures, {
      fees: feeModels(this.feeConfig()),
      spot,
      now,
      staleQuoteMs: this.staleQuoteMs(),
      capitalBorrowRateApr: this.cfg.capitalBorrowRateApr,
      capitalFreeDays: this.cfg.capitalFreeDays,
      nearExpiryDays: this.cfg.nearExpiryDays,
      referenceVenues: this.cfg.referenceVenues,
      usdtUsd: this.usdtRate?.latest() ?? null
    }) : [];
    return { underlying, rows, signals, parity, spot, oliveCaveats };
  }
  /** Chart payload: Derive quote smile + SVI curve vs Olive flat model vol. */
  async getSurface(underlying, expiryDate) {
    const payload = {
      underlying,
      expiryDate: expiryDate ?? null,
      deriveQuotes: [],
      deriveSvi: [],
      oliveModelVol: null,
      oliveSpot: null,
      oliveBounds: null
    };
    const rows = this.latest?.rows.filter((r) => r.underlying === underlying) ?? [];
    const expDate = expiryDate ?? rows[0]?.expiryDate ?? null;
    payload.expiryDate = expDate;
    for (const row of rows) {
      if (row.expiryDate !== expDate) continue;
      payload.deriveQuotes.push({
        strike: row.strike,
        kind: row.kind,
        iv: row.venues.derive?.iv ?? null,
        bid: row.venues.derive?.bid ?? null,
        ask: row.venues.derive?.ask ?? null
      });
    }
    try {
      const slices = await this.derive.getSVISlices(underlying);
      const slice = slices.find((s) => new Date(s.expiryTs).toISOString().slice(0, 10).replace(/-/g, "") === expDate) ?? slices[0];
      if (slice) {
        payload.deriveSvi = sampleSviSlice(slice).map((p) => ({ strike: p.strike, iv: p.iv }));
      }
    } catch {
    }
    const state = await this.olive.getMarketState(underlying).catch(() => null);
    payload.oliveModelVol = state?.modelVol ?? null;
    payload.oliveSpot = this.latest?.spots[underlying] ?? state?.spot ?? null;
    if (payload.expiryDate) {
      const ts = Date.UTC(
        Number(payload.expiryDate.slice(0, 4)),
        Number(payload.expiryDate.slice(4, 6)) - 1,
        Number(payload.expiryDate.slice(6, 8)),
        8
      );
      payload.oliveBounds = this.olive.getBounds(underlying, ts);
    }
    return payload;
  }
};
var WRAPPER_RATIO_BAND = { min: 0.95, max: 1.05 };
function wrapperHedgeSpot(deriveQuotes, extraChains) {
  for (const q of [...deriveQuotes.values(), ...extraChains.flatMap((c) => [...c.quotes.values()])]) {
    if (q.venue !== "olive" && q.indexPrice != null && q.indexPrice > 0) return q.indexPrice;
  }
  return null;
}
function wrapperAmmQuote(ratio, strike, quoteAt) {
  if (ratio == null) return { rejected: "wrapper_ratio_unknown" };
  if (!(ratio >= WRAPPER_RATIO_BAND.min && ratio <= WRAPPER_RATIO_BAND.max)) return { rejected: "wrapper_ratio_out_of_band" };
  const tokenStrike = Math.round(strike * ratio * 100) / 100;
  const res = quoteAt(tokenStrike);
  if (!("quote" in res)) return res;
  const r = tokenStrike / strike;
  const q = res.quote;
  const div = (v) => v == null ? v : v / r;
  return {
    quote: {
      ...q,
      bid: div(q.bid) ?? null,
      ask: div(q.ask) ?? null,
      mark: div(q.mark) ?? null,
      indexPrice: div(q.indexPrice),
      forward: div(q.forward)
    }
  };
}
function isOliveWrapper(map, underlying) {
  return map?.[underlying] != null;
}
function underlyingFlags(signals, underlying, now, cfg) {
  const outside = (cfg.stockUnderlyings ?? []).includes(underlying) && !isUsEquitySessionOpen(now);
  const wrapped = isOliveWrapper(cfg.oliveSymbolMap, underlying);
  if (!outside && !wrapped) return signals;
  const closed = (p) => outside && (p.buyVenue == null || p.sellVenue == null || [p.buyVenue, p.sellVenue].some((v) => VENUE_SPECS[v]?.stockHours !== "always"));
  const add = (p) => {
    const extra = [...closed(p) ? ["market_closed"] : [], ...wrapped && (p.buyVenue === "olive" || p.sellVenue === "olive") ? ["wrapper_basis"] : []];
    return extra.length ? { ...p, flags: [.../* @__PURE__ */ new Set([...p.flags, ...extra])] } : p;
  };
  return signals.map((s) => ({ ...add(s), alternatives: s.alternatives?.map(add), moreRoutes: s.moreRoutes?.map(add) }));
}

// src/alerts.ts
var Alerter = class {
  constructor(cfg) {
    this.cfg = cfg;
  }
  cfg;
  lastAlertPerPair = /* @__PURE__ */ new Map();
  lastMakerAlert = /* @__PURE__ */ new Map();
  /** A cycle landing while the previous digest is still posting skips; its pairs stay due. */
  sending = false;
  /** Retry-After from the last 429 — nothing is sent before this. */
  pausedUntil = 0;
  async process(signals, rows) {
    if (!this.cfg.alertsEnabled) return;
    const transport = this.transport();
    if (!transport) return;
    const now = Date.now();
    if (this.sending || now < this.pausedUntil) return;
    for (const [pair, ts] of this.lastAlertPerPair) {
      if (now - ts >= this.cfg.alertCooldownMs) this.lastAlertPerPair.delete(pair);
    }
    const makerPairs = /* @__PURE__ */ new Set();
    if (this.cfg.makerAlertsEnabled && rows) {
      this.sending = true;
      try {
        for (const h of await this.processMakerQuotes(transport, signals, rows, now)) makerPairs.add(h.pairKey);
      } finally {
        this.sending = false;
      }
      if (Date.now() < this.pausedUntil) return;
    }
    const due = [];
    for (const s of signals) {
      if (!s.isOpportunity) continue;
      if (this.cfg.alertsExecutableOnly && !isTwoLegExecutable(s)) continue;
      if (s.flags.some((f) => HEADLINE_BLOCKING_FLAGS.has(f))) continue;
      const honest = honestTotalNetUsdc(s) ?? 0;
      if (this.cfg.alertMinTotalUsdc > 0 && honest < this.cfg.alertMinTotalUsdc) continue;
      if (this.lastAlertPerPair.has(s.pairKey)) continue;
      if (makerPairs.has(s.pairKey) || this.makerAlerted(s.pairKey)) continue;
      due.push({ s, honest });
    }
    if (due.length === 0) return;
    const pays = new Map(due.map((d) => [d, signalCashFit(d.s, 1e3)?.totalUsdc ?? -Infinity]));
    due.sort((a, b2) => pays.get(b2) - pays.get(a) || b2.honest - a.honest);
    const limit = MAX_TEXT_CHARS[transport.kind];
    const batch = [];
    const blocks = [];
    let length = DIGEST_HEADER_RESERVE;
    for (const d of due) {
      const block = formatSignal(d.s);
      if (blocks.length > 0 && length + 2 + block.length > limit) break;
      batch.push(d);
      blocks.push(block);
      length += 2 + block.length;
    }
    const header = batch.length > 1 ? `options-arb \u2014 ${batch.length} new opportunities, best first

` : "";
    const text = header + blocks.join("\n\n");
    const payload = transport.kind === "discord" ? { username: "options-arb", content: text } : transport.kind === "telegram" ? { chat_id: this.cfg.telegramChatId, text } : batch.length === 1 ? { type: "iv_spread_opportunity", text, honestTotalUsdc: batch[0].honest, signal: batch[0].s, ts: new Date(now).toISOString() } : { type: "iv_spread_opportunities", text, items: batch.map((d) => ({ honestTotalUsdc: d.honest, signal: d.s })), ts: new Date(now).toISOString() };
    this.sending = true;
    try {
      await this.post(transport.url, payload);
      for (const d of batch) this.lastAlertPerPair.set(d.s.pairKey, now);
    } catch (err) {
      let pause = "";
      if (err instanceof RateLimitedError && err.retryAfterMs != null) {
        const ms = Math.min(err.retryAfterMs, MAX_PAUSE_MS);
        this.pausedUntil = Date.now() + ms;
        pause = ` \u2014 pausing alerts ${Math.ceil(ms / 1e3)}s`;
      }
      const keys = batch.length > 1 ? `${batch[0].s.pairKey} (+${batch.length - 1})` : batch[0].s.pairKey;
      console.warn(`[alerter] alert for ${keys} failed: ${err instanceof Error ? err.message : String(err)}${pause}`);
    } finally {
      this.sending = false;
    }
  }
  async processMakerQuotes(transport, signals, rows, now) {
    for (const [key, ts] of this.lastMakerAlert) {
      if (now - ts >= this.cfg.makerAlertCooldownMs) this.lastMakerAlert.delete(key);
    }
    const all = findMakerQuoteHits(signals, rows, this.cfg, now);
    const hits = all.filter((h) => !this.lastMakerAlert.has(h.key));
    if (hits.length === 0) return all;
    const limit = MAX_TEXT_CHARS[transport.kind];
    const batch = [];
    let text = "";
    for (const h of hits) {
      const block = formatMakerHit(h);
      if (batch.length > 0 && text.length + 2 + block.length > limit) break;
      text = batch.length > 0 ? `${text}

${block}` : block;
      batch.push(h);
    }
    text = text.slice(0, limit);
    const payload = transport.kind === "discord" ? { username: "options-arb", content: text } : transport.kind === "telegram" ? { chat_id: this.cfg.telegramChatId, text } : { type: "maker_quote", text, items: batch, ts: new Date(now).toISOString() };
    try {
      await this.post(transport.url, payload);
      for (const h of batch) this.lastMakerAlert.set(h.key, now);
    } catch (err) {
      if (err instanceof RateLimitedError && err.retryAfterMs != null) this.pausedUntil = Date.now() + Math.min(err.retryAfterMs, MAX_PAUSE_MS);
      console.warn(`[alerter] maker-quote alert for ${batch[0].key} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return all;
  }
  makerAlerted(pairKey) {
    for (const key of this.lastMakerAlert.keys()) if (key.startsWith(`${pairKey}|`)) return true;
    return false;
  }
  /**
   * One free-text notice (not a signal) through the preferred transport, e.g.
   * an Olive pool getting funded. Same gates as signal alerts: ALERTS_ENABLED,
   * a configured transport, and any Retry-After pause.
   */
  async notify(text) {
    const transport = this.transport();
    if (!this.cfg.alertsEnabled || !transport || Date.now() < this.pausedUntil) return false;
    const body = text.slice(0, MAX_TEXT_CHARS[transport.kind]);
    const payload = transport.kind === "discord" ? { username: "options-arb", content: body } : transport.kind === "telegram" ? { chat_id: this.cfg.telegramChatId, text: body } : { type: "notice", text: body, ts: (/* @__PURE__ */ new Date()).toISOString() };
    try {
      await this.post(transport.url, payload);
      return true;
    } catch (err) {
      if (err instanceof RateLimitedError && err.retryAfterMs != null) this.pausedUntil = Date.now() + Math.min(err.retryAfterMs, MAX_PAUSE_MS);
      console.warn(`[alerter] notice failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }
  /** First configured transport wins: Discord, then Telegram, then the generic webhook. */
  transport() {
    if (this.cfg.discordWebhookUrl) return { kind: "discord", url: this.cfg.discordWebhookUrl };
    if (this.cfg.telegramBotToken && this.cfg.telegramChatId) {
      return { kind: "telegram", url: `https://api.telegram.org/bot${this.cfg.telegramBotToken}/sendMessage` };
    }
    if (this.cfg.alertWebhookUrl) return { kind: "webhook", url: this.cfg.alertWebhookUrl };
    return null;
  }
  /**
   * One clearly labelled test message through EVERY configured transport
   * (not just the preferred one) — proves delivery end to end. Ignores
   * ALERTS_ENABLED: it is an explicit operator action (npm run alert:test).
   */
  async sendTest(text = "\u{1F9EA} options-arb alert test \u2014 delivery check, not a signal") {
    const targets = [];
    if (this.cfg.discordWebhookUrl) targets.push(["discord", this.cfg.discordWebhookUrl, { username: "options-arb", content: text }]);
    if (this.cfg.telegramBotToken && this.cfg.telegramChatId) {
      targets.push(["telegram", `https://api.telegram.org/bot${this.cfg.telegramBotToken}/sendMessage`, { chat_id: this.cfg.telegramChatId, text }]);
    }
    if (this.cfg.alertWebhookUrl) targets.push(["webhook", this.cfg.alertWebhookUrl, { type: "test", text, ts: (/* @__PURE__ */ new Date()).toISOString() }]);
    return Promise.all(
      targets.map(
        ([transport, url, payload]) => this.post(url, payload).then(
          () => ({ transport, ok: true }),
          (err) => ({ transport, ok: false, error: err instanceof Error ? err.message : String(err) })
        )
      )
    );
  }
  async post(url, payload) {
    const res = await fetchWithTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (res.status === 429) throw new RateLimitedError(await retryAfterMs(res));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }
};
var MAX_TEXT_CHARS = { discord: 2e3, telegram: 4096, webhook: 4e3 };
var DIGEST_HEADER_RESERVE = 64;
var MAX_PAUSE_MS = 10 * 6e4;
var RateLimitedError = class extends Error {
  constructor(retryAfterMs2) {
    super("HTTP 429");
    this.retryAfterMs = retryAfterMs2;
  }
  retryAfterMs;
};
async function retryAfterMs(res) {
  const header = Number(res.headers?.get?.("retry-after"));
  if (Number.isFinite(header) && header > 0) return header * 1e3;
  const body = typeof res.json === "function" ? await res.json().catch(() => null) : null;
  const s = body?.retry_after ?? body?.parameters?.retry_after;
  return typeof s === "number" && s > 0 ? s * 1e3 : null;
}
function per1000Note(pays) {
  return pays != null ? ` \xB7 $${pays.toFixed(2)} per $1,000` : "";
}
function formatSignal(s) {
  const expectedNote = s.expectedTotalNetUsdc != null && s.expectedTotalNetUsdc < (s.totalNetUsdc ?? 0) ? ` (fill model: ${s.expectedTotalNetUsdc.toFixed(2)} after rate impact)` : "";
  return [
    `\u{1F3AF} ${s.pairKey} \u2014 buy ${s.buyVenue} \xB7 sell ${s.sellVenue}`,
    `spread ${s.ivSpreadVols} vol pts (${s.ivSpreadBps} bps) \xB7 ${s.kind.toUpperCase()}`,
    `net ${s.netAfterCapitalUsdc} USDC/ctr \xB7 size ${honestClipSize(s)}${capitalNote(s.capitalUsdc, honestClipSize(s), s.roiApyPct)}${per1000Note(signalCashFit(s, 1e3)?.totalUsdc)}`,
    `total ${s.totalNetUsdc} USDC${expectedNote}${closingRiskNote(closingRiskUsdc(s, s.underlying), honestClipSize(s), honestTotalNetUsdc(s))}`,
    s.flags.length > 0 ? `flags: ${s.flags.join(",")}` : ""
  ].filter(Boolean).join("\n");
}
var MAKER_FLAG2 = "single_maker";
var MAKER_LEG_BOOK_FLAGS = /* @__PURE__ */ new Set(["wide_book", "thin_book", "one_sided"]);
function hedgeBookClean(q, cfg) {
  const bid = q?.bid ?? 0;
  const ask = q?.ask ?? 0;
  if (!(bid > 0 && ask > 0)) return false;
  if ((q.bidSize ?? 0) < cfg.minBookSize || (q.askSize ?? 0) < cfg.minBookSize) return false;
  return (ask - bid) / ((ask + bid) / 2) <= cfg.maxRelBookWidth;
}
function findMakerQuoteHits(signals, rows, cfg, now) {
  const hits = [];
  for (const s of signals) {
    const row = rows.get(s.pairKey);
    if (!row) continue;
    const candidates2 = [
      { buyVenue: s.buyVenue, sellVenue: s.sellVenue, entry: s.entryPriceUsdc, exit: s.exitPriceUsdc, net: s.netAfterCapitalUsdc, size: honestClipSize(s), total: honestTotalNetUsdc(s), capital: s.capitalUsdc, fees: orderFeesUsdc(s), basis: s.settlementBasisUsdc, flags: s.flags },
      ...(s.alternatives ?? []).map((a) => ({
        buyVenue: a.buyVenue,
        sellVenue: a.sellVenue,
        entry: a.entryPriceUsdc,
        exit: a.exitPriceUsdc,
        net: a.netAfterCapitalUsdc,
        size: a.maxExecutableSize,
        total: a.honestTotalNetUsdc,
        capital: a.capitalUsdc,
        fees: orderFeesUsdc(a),
        basis: a.settlementBasisUsdc,
        flags: a.flags
      }))
    ];
    let clean = null;
    for (const c of candidates2) {
      if (!c.buyVenue || !c.sellVenue || c.net == null || !isTwoLegExecutable({ buyVenue: c.buyVenue, sellVenue: c.sellVenue, flags: c.flags })) continue;
      if (c.flags.includes(MAKER_FLAG2) || c.flags.some((f) => HEADLINE_BLOCKING_FLAGS.has(f))) continue;
      if (clean == null || c.net > clean.netPerContractUsdc) clean = { buyVenue: c.buyVenue, sellVenue: c.sellVenue, netPerContractUsdc: c.net };
    }
    for (const c of candidates2) {
      if (!c.buyVenue || !c.sellVenue || !isTwoLegExecutable({ buyVenue: c.buyVenue, sellVenue: c.sellVenue, flags: c.flags })) continue;
      if (!c.flags.includes(MAKER_FLAG2)) continue;
      const blocking = c.flags.filter((f) => f !== MAKER_FLAG2 && HEADLINE_BLOCKING_FLAGS.has(f));
      if (blocking.some((f) => !MAKER_LEG_BOOK_FLAGS.has(f))) continue;
      if (c.net == null || c.total == null || c.total < cfg.makerAlertMinTotalUsdc) continue;
      if (c.entry == null || c.exit == null) continue;
      const minPct = cfg.makerAlertMinNetPct ?? 0;
      const netPct = c.entry > 0 ? c.net / c.entry : null;
      if (c.net < cfg.makerAlertMinNetUsdc && !(minPct > 0 && netPct != null && netPct >= minPct)) continue;
      const sellQuote = row.legs[c.sellVenue]?.quote ?? null;
      const buyQuote = row.legs[c.buyVenue]?.quote ?? null;
      const makerIsSell = sellQuote?.flags?.includes(MAKER_FLAG2) ?? false;
      if (!makerIsSell && !buyQuote?.flags?.includes(MAKER_FLAG2)) continue;
      const makerQuote = makerIsSell ? sellQuote : buyQuote;
      const hedgeQuote = makerIsSell ? buyQuote : sellQuote;
      if (blocking.length > 0 && !hedgeBookClean(hedgeQuote, cfg)) continue;
      const makerPrice = makerIsSell ? c.exit : c.entry;
      const theo = makerQuote.theoreticalPrice ?? null;
      const theoMultiple = theo != null && theo > 0 && makerPrice > 0 ? makerIsSell ? makerPrice / theo : theo / makerPrice : null;
      if (cfg.makerAlertMinTheoMultiple > 0 && (theoMultiple == null || theoMultiple < cfg.makerAlertMinTheoMultiple)) continue;
      const cleanMultiple = clean != null && clean.netPerContractUsdc > 0 ? c.net / clean.netPerContractUsdc : null;
      const minClean = cfg.makerAlertMinCleanMultiple ?? 0;
      if (minClean > 0 && cleanMultiple != null && cleanMultiple < minClean) continue;
      const makerVenue = makerIsSell ? c.sellVenue : c.buyVenue;
      const spot = makerQuote.indexPrice ?? null;
      const margin = makerIsSell && makerVenue === "hypercall" && spot != null && makerQuote.iv != null ? hypercallShortMargin({ spot, strike: s.strike, kind: s.kind, tauYears: yearsBetween(now, s.expiryTs), vol: makerQuote.iv }) : null;
      hits.push({
        key: `${s.pairKey}|${c.buyVenue}>${c.sellVenue}`,
        pairKey: s.pairKey,
        kind: s.kind,
        buyVenue: c.buyVenue,
        sellVenue: c.sellVenue,
        makerVenue,
        makerSide: makerIsSell ? "bid" : "ask",
        makerPrice,
        makerSize: makerIsSell ? makerQuote.bidSize : makerQuote.askSize,
        theoreticalPrice: theo,
        theoMultiple,
        cleanRoute: clean,
        cleanMultiple,
        hedgeVenue: makerIsSell ? c.buyVenue : c.sellVenue,
        hedgePrice: makerIsSell ? c.entry : c.exit,
        hedgeSize: (makerIsSell ? hedgeQuote?.askSize : hedgeQuote?.bidSize) ?? null,
        netPerContractUsdc: c.net,
        netPctOfEntry: netPct,
        clipSize: c.size,
        totalUsdc: c.total,
        per1000Usdc: payPerThousand({ size: c.size, totalUsdc: c.total, capitalPerContractUsdc: c.capital, orderFeesUsdc: c.fees }),
        closingRiskUsdc: closingRiskUsdc({ buyVenue: c.buyVenue, sellVenue: c.sellVenue, settlementBasisUsdc: c.basis }, s.underlying),
        marginPerContract: margin && { imUsd: margin.imUsd, mmUsd: margin.mmUsd }
      });
    }
  }
  return hits.sort((a, b2) => b2.totalUsdc - a.totalUsdc);
}
function formatMakerHit(h) {
  const label2 = (v) => VENUE_SPECS[v]?.label ?? v;
  const size = (x) => x == null ? "?" : String(Number(x.toFixed(4)));
  const makerAction = h.makerSide === "bid" ? "sell to" : "buy from";
  const hedgeAction = h.makerSide === "bid" ? "buy on" : "sell on";
  const model = h.theoreticalPrice != null ? ` \xB7 ${label2(h.makerVenue)} model ${h.theoreticalPrice.toFixed(2)}${h.theoMultiple != null ? ` (${h.theoMultiple.toFixed(1)}\xD7 in our favour)` : ""}` : "";
  return [
    `\u26A1 MAKER QUOTE \u2014 ${h.pairKey} ${h.kind.toUpperCase()}`,
    `${makerAction} ${label2(h.makerVenue)} ${h.makerSide} ${h.makerPrice.toFixed(2)} \xD7 ${size(h.makerSize)} (single maker)${model}`,
    `${hedgeAction} ${label2(h.hedgeVenue)} ${h.makerSide === "bid" ? "ask" : "bid"} ${h.hedgePrice.toFixed(2)} \xD7 ${size(h.hedgeSize)}`,
    `net ${h.netPerContractUsdc.toFixed(2)} USDC/ctr after fees + capital${h.netPctOfEntry != null ? ` (${(h.netPctOfEntry * 100).toFixed(0)}% of cost)` : ""} \xB7 clip ${size(h.clipSize)} \u2192 ${h.totalUsdc.toFixed(2)} USDC${per1000Note(h.per1000Usdc)}${closingRiskNote(h.closingRiskUsdc, h.clipSize, h.totalUsdc)}`,
    h.cleanRoute && h.cleanMultiple != null ? `${h.cleanMultiple.toFixed(1)}\xD7 the best route without a single maker (${label2(h.cleanRoute.buyVenue)} \u2192 ${label2(h.cleanRoute.sellVenue)} ${h.cleanRoute.netPerContractUsdc.toFixed(2)}/ctr)` : "no profitable route without the maker",
    h.marginPerContract ? `${label2(h.makerVenue)} margin \u2248 ${h.marginPerContract.imUsd.toFixed(0)} USDC/ctr IM (MM ${h.marginPerContract.mmUsd.toFixed(0)}) after an RFQ fill \u2014 estimate` : "",
    "\u26A0 one maker \u2014 check the live quote; these get pulled fast"
  ].filter(Boolean).join("\n");
}

// src/api/server.ts
import { existsSync as existsSync3 } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { join as join2, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import compress from "@fastify/compress";
import fastifyStatic from "@fastify/static";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify from "fastify";

// src/listingWatch.ts
import { existsSync as existsSync2, readFileSync as readFileSync2, writeFileSync as writeFileSync2 } from "node:fs";
var LISTING_VENUES = ["derive", "hypercall", "deribit", "okx", "gate"];
var LISTING_URLS = {
  derive: { url: "https://api.derive.xyz/v3/public/get_all_currencies", body: {} },
  hypercall: { url: "https://api.hypercall.xyz/markets" },
  deribit: { url: "https://www.deribit.com/api/v2/public/get_instruments?currency=any&kind=option&expired=false" },
  okx: { url: "https://www.okx.com/api/v5/public/underlying?instType=OPTION" },
  gate: { url: "https://api.gateio.ws/api/v4/options/underlyings" }
};
var symbols = (xs) => [...new Set(xs.filter((x) => typeof x === "string" && x.length > 0).map((x) => x.toUpperCase()))].sort();
function parseListing(venue, body) {
  const b2 = body;
  let out;
  switch (venue) {
    case "derive": {
      const rows = b2.result;
      if (!Array.isArray(rows)) throw new Error("derive listing: no result array");
      out = symbols(rows.filter((r) => r.option != null).map((r) => r.currency));
      break;
    }
    case "hypercall": {
      const rows = b2.data;
      if (!Array.isArray(rows)) throw new Error("hypercall listing: no data array");
      out = symbols(rows.map((r) => r.underlying));
      break;
    }
    case "deribit": {
      const rows = b2.result;
      if (!Array.isArray(rows)) throw new Error("deribit listing: no result array");
      out = symbols(rows.filter((r) => r.kind === "option").map((r) => r.base_currency));
      break;
    }
    case "okx": {
      const data = b2.data;
      if (b2.code !== "0" || !Array.isArray(data)) throw new Error(`okx listing: code ${String(b2.code)}`);
      out = symbols(data.flat().map((u) => typeof u === "string" ? u.split("-")[0] : null));
      break;
    }
    case "gate": {
      const rows = Array.isArray(body) ? body : b2.result;
      if (!Array.isArray(rows)) throw new Error("gate listing: not an array");
      out = symbols(rows.map((r) => typeof r.name === "string" ? r.name.split("_")[0] : null));
      break;
    }
  }
  if (out.length === 0) throw new Error(`${venue} listing: empty`);
  return out;
}
function diffListings(prev, next, tracked) {
  const trackedSet = new Set(tracked.map((t) => t.toUpperCase()));
  const changes = [];
  for (const venue of LISTING_VENUES) {
    const before = prev[venue];
    const after = next[venue];
    if (!before || !after) continue;
    const had = new Set(before);
    for (const u of after) {
      if (had.has(u)) continue;
      const alsoOn = LISTING_VENUES.filter((v) => v !== venue && next[v]?.includes(u));
      changes.push({ venue, underlying: u, alsoOn, tracked: trackedSet.has(u) });
    }
  }
  return changes;
}
var VENUE_NAME = {
  derive: "Derive",
  hypercall: "Hypercall",
  deribit: "Deribit",
  okx: "OKX",
  gate: "Gate",
  aevo: "Aevo",
  paradex: "Paradex",
  coincall: "Coincall",
  callput: "Callput"
};
var vname = (v) => VENUE_NAME[v] ?? v;
function formatListingChanges(changes) {
  const lines = changes.map((c) => {
    const where = c.alsoOn.length ? `also on ${c.alsoOn.map(vname).join(", ")}` : "no other watched venue lists it";
    const action = c.tracked ? "tracked" : c.alsoOn.length ? `not tracked \u2014 add ${c.underlying} to UNDERLYINGS to compare` : "not tracked";
    return `\u2022 ${vname(c.venue)} now lists ${c.underlying} options \u2014 ${where} \xB7 ${action}`;
  });
  return `\u{1F195} LISTINGS
${lines.join("\n")}`;
}
var VOL_GAP_SKIP_FLAGS = /* @__PURE__ */ new Set(["wrapper_basis", "indicative_quote", "reference_venue"]);
function exactLeg(row, v) {
  const leg = row.legs[v];
  if (!leg?.quote || (leg.strikeOffset ?? 0) !== 0 || (leg.expiryOffsetDays ?? 0) !== 0) return null;
  return leg.quote;
}
function venuesByExpiry(rows, exclude = ["olive"]) {
  const out = /* @__PURE__ */ new Map();
  for (const r of rows) {
    const key = `${r.underlying}|${r.expiryTs}`;
    for (const v of Object.keys(r.legs)) {
      if (exclude.includes(v) || !exactLeg(r, v)) continue;
      let set = out.get(key);
      if (!set) out.set(key, set = /* @__PURE__ */ new Set());
      set.add(v);
    }
  }
  return out;
}
var median2 = (xs) => {
  const s = [...xs].sort((a, b2) => a - b2);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
function expiryVolGaps(rows, now, opts) {
  const groups = /* @__PURE__ */ new Map();
  for (const r of rows) {
    const tau = (r.expiryTs - now) / (365 * 864e5);
    if (!(tau > 0)) continue;
    const venues = Object.keys(r.legs).filter((v) => !opts.exclude.includes(v));
    for (const buy of venues) {
      const qa = exactLeg(r, buy);
      if (!qa || qa.ask == null || qa.ask <= 0 || now - qa.ts > opts.staleMs || qa.flags?.some((f) => VOL_GAP_SKIP_FLAGS.has(f))) continue;
      for (const sell of venues) {
        if (sell === buy) continue;
        const qb = exactLeg(r, sell);
        if (!qb || qb.bid == null || qb.bid <= 0 || now - qb.ts > opts.staleMs || qb.flags?.some((f) => VOL_GAP_SKIP_FLAGS.has(f))) continue;
        const spot = qa.indexPrice ?? qb.indexPrice;
        if (spot == null || spot <= 0 || Math.abs(Math.log(r.strike / spot)) > opts.maxLogMoneyness) continue;
        const key = `${r.underlying}|${r.expiryTs}|${buy}>${sell}`;
        let g = groups.get(key);
        if (!g) groups.set(key, g = { underlying: r.underlying, expiryTs: r.expiryTs, expiryDate: r.expiryDate, spot, pts: [], compared: 0, buy, sell });
        g.compared++;
        if (qb.bid <= qa.ask) continue;
        const base = { forward: spot, strike: r.strike, tauYears: tau, discountFactor: 1, kind: r.kind };
        const ivAsk = impliedVol(qa.ask, base);
        const ivBid = impliedVol(qb.bid, base);
        if (ivAsk == null || ivBid == null) continue;
        const ctx = { notional: spot, underlying: r.underlying, kind: r.kind, strike: r.strike, tteDays: tau * 365 };
        const feeBuy = opts.fees?.[buy];
        const feeSell = opts.fees?.[sell];
        const crossUsd = qb.bid - qa.ask;
        const netPerContractUsd = crossUsd - (feeBuy?.perContract({ ...ctx, legPrice: qa.ask, side: "buy" }) ?? 0) - (feeSell?.perContract({ ...ctx, legPrice: qb.bid, side: "sell" }) ?? 0);
        const size = qa.askSize != null && qa.askSize > 0 && qb.bidSize != null && qb.bidSize > 0 ? Math.min(qa.askSize, qb.bidSize) : null;
        const netUsd = size == null ? null : size * netPerContractUsd - (feeBuy?.perOrder ?? 0) - (feeSell?.perOrder ?? 0);
        g.pts.push({
          pairKey: r.pairKey,
          strike: r.strike,
          kind: r.kind,
          ask: qa.ask,
          askSize: qa.askSize ?? null,
          bid: qb.bid,
          bidSize: qb.bidSize ?? null,
          ivAsk,
          ivBid,
          crossUsd,
          netPerContractUsd,
          size,
          netUsd,
          paysAfterFees: netPerContractUsd > 0 && (netUsd == null || netUsd > 0),
          flags: [.../* @__PURE__ */ new Set([...qa.flags ?? [], ...qb.flags ?? []])].sort()
        });
      }
    }
  }
  const out = [];
  for (const [key, g] of groups) {
    if (g.pts.length === 0) continue;
    const paying = g.pts.filter((p) => p.paysAfterFees);
    const basis = paying.length > 0 ? paying : g.pts;
    const sizes = paying.map((p) => p.size);
    out.push({
      key,
      underlying: g.underlying,
      expiryTs: g.expiryTs,
      expiryDate: g.expiryDate,
      buyVenue: g.buy,
      sellVenue: g.sell,
      compared: g.compared,
      crossing: paying.length,
      crossingBeforeFees: g.pts.length,
      medianVolGap: median2(basis.map((p) => p.ivBid - p.ivAsk)),
      medianCrossPct: median2(basis.map((p) => p.crossUsd / p.ask)),
      sumNetUsd: paying.reduce((s, p) => s + (p.netUsd ?? 0), 0),
      minSize: sizes.length === 0 || sizes.some((s) => s == null) ? null : Math.min(...sizes),
      spot: g.spot,
      contracts: [...g.pts].sort((a, b2) => Number(b2.paysAfterFees) - Number(a.paysAfterFees) || (b2.netUsd ?? b2.netPerContractUsd) - (a.netUsd ?? a.netPerContractUsd)),
      flags: [...new Set(basis.flatMap((p) => p.flags))].sort()
    });
  }
  return out.sort((a, b2) => b2.medianVolGap - a.medianVolGap);
}
var passesVolGap = (g, t) => g.crossing >= t.minStrikes && g.medianVolGap >= t.minVolGap && g.medianCrossPct >= t.minCrossPct;
var fmtExpiry = (ts) => new Date(ts).toISOString().slice(0, 16).replace("T", " ") + " UTC";
var VOL_GAP_LINES = 6;
var fmtNum = (x) => String(+x.toFixed(4));
var fmtSz = (x) => x == null ? "size ?" : String(Math.round(x));
function formatVolGap(g) {
  const flags = g.flags.length ? ` \xB7 flags: ${g.flags.join(", ")}` : "";
  const paying = g.contracts.filter((c) => c.paysAfterFees);
  const total = paying.some((c) => c.netUsd != null) ? ` \xB7 $${g.sumNetUsd.toFixed(2)} after fees at the shown sizes` : "";
  const lines = paying.slice(0, VOL_GAP_LINES).map((c) => {
    const at = c.netUsd == null ? "size not shown on one side" : `$${c.netUsd.toFixed(2)} for ${fmtSz(c.size)}`;
    return `\u2022 ${fmtNum(c.strike)} ${c.kind === "call" ? "C" : "P"}: buy ${fmtNum(c.ask)} \xD7${fmtSz(c.askSize)} \u2192 sell ${fmtNum(c.bid)} \xD7${fmtSz(c.bidSize)} \xB7 +$${c.netPerContractUsd.toFixed(3)}/ct after fees \xB7 ${at}`;
  });
  const more = paying.length > VOL_GAP_LINES ? [`+${paying.length - VOL_GAP_LINES} more after fees`] : [];
  const unpaid = g.crossingBeforeFees - g.crossing;
  const note = unpaid > 0 ? [`(${unpaid} more cross only before fees)`] : [];
  return [
    `\u{1F4D0} VOL GAP \u2014 ${g.underlying} ${fmtExpiry(g.expiryTs)}: buy ${vname(g.buyVenue)} / sell ${vname(g.sellVenue)}`,
    `${g.crossing}/${g.compared} near-money strikes cross after fees \xB7 median ${(g.medianVolGap * 100).toFixed(0)} vols, ${(g.medianCrossPct * 100).toFixed(0)}% of the ask${total} \xB7 spot ${g.spot}${flags}`,
    ...lines,
    ...more,
    ...note
  ].join("\n");
}
function formatNewExpiry(underlying, expiryTs, added, all, gaps) {
  const best = gaps[0];
  const gap = best ? ` \xB7 widest cross: buy ${vname(best.buyVenue)} / sell ${vname(best.sellVenue)}, ${(best.medianVolGap * 100).toFixed(0)} vols on ${best.crossing} strikes` : " \xB7 no crossing quotes yet";
  return `\u{1F4C5} EXPIRY \u2014 ${underlying} ${fmtExpiry(expiryTs)} now listed on ${all.map(vname).join(" + ")} (new: ${added.map(vname).join(", ")})${gap}`;
}
var ListingWatcher = class {
  constructor(opts) {
    this.opts = opts;
    this.stored = this.load();
  }
  opts;
  timer = null;
  stored;
  streak = /* @__PURE__ */ new Map();
  lastSent = /* @__PURE__ */ new Map();
  gaps = [];
  lastCycleAt = null;
  lastListingPollAt = null;
  listingErrors = {};
  sending = false;
  load() {
    try {
      if (existsSync2(this.opts.stateFile)) {
        const s = JSON.parse(readFileSync2(this.opts.stateFile, "utf8"));
        return { listings: s.listings ?? {}, expiries: s.expiries ?? {} };
      }
    } catch {
    }
    return { listings: {}, expiries: {} };
  }
  save() {
    writeFileSync2(this.opts.stateFile, JSON.stringify(this.stored, null, 1));
  }
  async fetchJson(venue) {
    if (this.opts.fetchJson) return this.opts.fetchJson(venue);
    const { url, body } = LISTING_URLS[venue];
    const res = await fetchWithTimeout(url, body === void 0 ? { headers: { Accept: "application/json" } } : { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  /** One listing pass. A venue that fails keeps its stored list (no alert on errors); the first read of a venue is its baseline. */
  async pollListings() {
    const next = { ...this.stored.listings };
    const errors = {};
    for (const v of this.opts.venues) {
      try {
        next[v] = parseListing(v, await this.fetchJson(v));
      } catch (err) {
        errors[v] = err instanceof Error ? err.message : String(err);
      }
    }
    this.lastListingPollAt = Date.now();
    this.listingErrors = errors;
    const changes = diffListings(this.stored.listings, next, this.opts.tracked);
    if (changes.length === 0 || await this.opts.notify(formatListingChanges(changes))) {
      this.stored.listings = next;
      this.save();
    }
    return changes;
  }
  /** Called after every cycle with its matched rows. Returns the notices it sent. */
  async observeCycle(rows, now, staleMs, fees) {
    const list2 = [...rows];
    this.lastCycleAt = now;
    this.gaps = expiryVolGaps(list2, now, { maxLogMoneyness: this.opts.maxLogMoneyness, staleMs, exclude: ["olive"], fees });
    if (this.sending) return [];
    this.sending = true;
    try {
      const sent = [];
      const firstCycle = Object.keys(this.stored.expiries).length === 0;
      let dirty = false;
      for (const [key, venues] of venuesByExpiry(list2)) {
        const had = this.stored.expiries[key];
        const added = [...venues].filter((v) => !had?.includes(v));
        if (added.length === 0) continue;
        const all = [.../* @__PURE__ */ new Set([...had ?? [], ...venues])].sort();
        const announce = !firstCycle && had != null && all.length >= 2;
        if (announce) {
          const [underlying, ts] = key.split("|");
          const text = formatNewExpiry(underlying, Number(ts), added, all, this.gaps.filter((g) => `${g.underlying}|${g.expiryTs}` === key));
          if (!await this.opts.notify(text)) continue;
          sent.push(text);
        }
        this.stored.expiries[key] = all;
        dirty = true;
      }
      for (const key of Object.keys(this.stored.expiries)) {
        if (Number(key.split("|")[1]) < now) {
          delete this.stored.expiries[key];
          dirty = true;
        }
      }
      if (dirty) this.save();
      const passing = /* @__PURE__ */ new Set();
      for (const g of this.gaps) {
        if (!passesVolGap(g, this.opts)) continue;
        passing.add(g.key);
        const n = (this.streak.get(g.key) ?? 0) + 1;
        this.streak.set(g.key, n);
        if (n < this.opts.sustainCycles || now - (this.lastSent.get(g.key) ?? 0) < this.opts.cooldownMs) continue;
        const text = formatVolGap(g);
        if (await this.opts.notify(text)) {
          this.lastSent.set(g.key, now);
          sent.push(text);
        }
      }
      for (const k of [...this.streak.keys()]) if (!passing.has(k)) this.streak.delete(k);
      return sent;
    } finally {
      this.sending = false;
    }
  }
  snapshot() {
    return { listings: this.stored.listings, lastListingPollAt: this.lastListingPollAt, listingErrors: this.listingErrors, gaps: this.gaps, lastCycleAt: this.lastCycleAt };
  }
  start() {
    const run = () => {
      void this.pollListings().catch((err) => console.warn("[listing-watch] listing poll failed:", err instanceof Error ? err.message : err));
    };
    run();
    this.timer = setInterval(run, this.opts.listingIntervalMs);
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
};

// src/api/server.ts
var EPISODE_SUMMARY_CACHE_MS = 3e4;
var REALTIME_DEGRADED_AFTER_MS = 12e4;
var CORE_VENUES = /* @__PURE__ */ new Set(["derive", "olive"]);
function buildHealthRollup(input) {
  const { health, realtime, now } = input;
  if (!health) return { status: "starting", reasons: ["no_cycle_yet"], warnings: [] };
  const reasons = [];
  const warnings = [];
  for (const v of CORE_VENUES) {
    const st = health.venues[v]?.status;
    if (st !== "ok") reasons.push(`${v}_${st ?? "unknown"}`);
  }
  for (const [v, h] of Object.entries(health.venues)) {
    if (!CORE_VENUES.has(v) && h?.status !== "ok") warnings.push(`${v}_${h?.status ?? "unknown"}`);
  }
  if (health.lastCycleMs != null && now - health.lastCycleMs > 3 * input.pollIntervalMs) {
    reasons.push(`cycle_stale_${Math.round((now - health.lastCycleMs) / 1e3)}s`);
  }
  if (realtime && realtime.status !== "stopped") {
    const since = realtime.statusSinceMs;
    const statusStuck = realtime.status !== "live" && (since == null || now - since > REALTIME_DEGRADED_AFTER_MS);
    if (statusStuck) {
      reasons.push(`realtime_${realtime.status}${since != null ? `_${Math.round((now - since) / 1e3)}s` : ""}`);
    } else if (realtime.tickerSilenceMs != null && realtime.tickerSilenceMs > REALTIME_DEGRADED_AFTER_MS) {
      reasons.push(`realtime_no_ticker_${Math.round(realtime.tickerSilenceMs / 1e3)}s`);
    }
  }
  if (input.oliveCaveats.includes("market_file_stale")) reasons.push("market_file_stale");
  return { status: reasons.length ? "degraded" : "ok", reasons, warnings };
}
function buildKpis(signals) {
  const honestTotal = (s) => honestTotalNetUsdc(s) ?? 0;
  const profitable = signals.filter(isHeadlineProfitable).sort((a, b2) => honestTotal(b2) - honestTotal(a));
  const executable = profitable.filter(isTwoLegExecutable);
  const closest = signals.filter(
    (s) => isTwoLegExecutable(s) && !s.flags.includes("price_distortion") && s.netAfterCapitalUsdc != null && !s.isProfitable
  ).sort((a, b2) => (b2.netAfterCapitalUsdc ?? -Infinity) - (a.netAfterCapitalUsdc ?? -Infinity))[0] ?? null;
  const bestPerPool = /* @__PURE__ */ new Map();
  for (const s of executable) {
    const t = honestTotal(s);
    const pool = s.buyVenue === "olive" || s.sellVenue === "olive" ? `olive:${s.underlying}` : s.pairKey;
    if (t > (bestPerPool.get(pool) ?? -Infinity)) bestPerPool.set(pool, t);
  }
  return {
    topExecutable: executable.slice(0, 3),
    topAny: profitable.slice(0, 3),
    executableProfitableCount: executable.length,
    lpOnlyProfitableCount: profitable.length - executable.length,
    opportunitiesCount: signals.filter((s) => s.isOpportunity).length,
    totalExecutableUsd: Math.round([...bestPerPool.values()].reduce((a, b2) => a + b2, 0) * 100) / 100,
    closest
  };
}
var WS_MAX_BUFFERED_BYTES = 1 << 20;
var WS_STUCK_FRAMES = 20;
function sendOrSkip(socket, state, msg) {
  if (socket.bufferedAmount > WS_MAX_BUFFERED_BYTES) {
    if (++state.lagging >= WS_STUCK_FRAMES) socket.terminate();
    return;
  }
  state.lagging = 0;
  socket.send(msg);
}
async function buildServer(deps) {
  const { cfg, orchestrator, storage, olive } = deps;
  const app = Fastify({ logger: false });
  await app.register(cors, { origin: true });
  await app.register(compress, { threshold: 1024, encodings: ["gzip", "deflate"] });
  await app.register(websocket, { options: { perMessageDeflate: { threshold: 1024 } } });
  const overviewConfig = {
    ivSpreadThresholdVols: cfg.ivSpreadThresholdVols,
    pollIntervalMs: cfg.pollIntervalMs,
    underlyings: cfg.underlyings,
    fees: {
      deriveTakerFeeBps: cfg.deriveTakerFeeBps,
      oliveFee: `min(${cfg.oliveFeeNotionalBps} bps notional, ${cfg.oliveFeePremiumPct}% premium)`,
      solanaFeeUsdc: cfg.solanaFeeUsdc,
      capitalBorrowRateApr: cfg.capitalBorrowRateApr,
      capitalFreeDays: cfg.capitalFreeDays
    }
  };
  const normalizeUnderlying = (u) => {
    const s = typeof u === "string" ? u.trim().toUpperCase() : "";
    return cfg.underlyings.includes(s) ? s : cfg.underlyings[0] ?? "";
  };
  const metaOf = (latest) => ({
    ts: latest.ts,
    durationMs: latest.durationMs,
    health: latest.health,
    spots: latest.spots,
    realtime: latest.realtime,
    oliveCaveats: latest.oliveCaveats,
    config: latest.config
  });
  app.get("/api/overview", async (req) => {
    const q = req.query;
    const latest = orchestrator.latest;
    if (!latest) {
      return {
        ts: null,
        rows: [],
        signals: [],
        health: null,
        spots: {},
        realtime: null,
        oliveCaveats: [],
        config: { ivSpreadThresholdVols: cfg.ivSpreadThresholdVols, pollIntervalMs: cfg.pollIntervalMs, underlyings: cfg.underlyings, fees: {} },
        underlying: null,
        kpi: buildKpis([])
      };
    }
    const filtered = q.underlying !== void 0;
    const underlying = filtered ? normalizeUnderlying(q.underlying || kpiOf(latest).topExecutable[0]?.underlying) : null;
    return {
      ...metaOf(latest),
      rows: filtered ? latest.rows.filter((r) => r.underlying === underlying) : latest.rows,
      signals: filtered ? latest.signals.filter((s) => s.underlying === underlying) : latest.signals,
      underlying,
      kpi: kpiOf(latest)
    };
  });
  app.get("/api/opportunities", async () => {
    const latest = orchestrator.latest;
    const signals = (latest?.signals ?? []).filter((s) => s.isOpportunity);
    return { ts: latest?.ts ?? null, signals, config: latest?.config ?? null };
  });
  app.get("/api/maker-hits", async (req) => {
    const q = req.query;
    const latest = orchestrator.latest;
    const laneCfg = q.all === "1" ? { ...cfg, makerAlertMinCleanMultiple: 0 } : cfg;
    const hits = latest ? findMakerQuoteHits(latest.signals, orchestrator.fullRows, laneCfg, latest.ts) : [];
    return { ts: latest?.ts ?? null, minCleanMultiple: cfg.makerAlertMinCleanMultiple, minTheoMultiple: cfg.makerAlertMinTheoMultiple, hits };
  });
  app.get("/api/surface", async (req, reply) => {
    const q = req.query;
    const underlying = (q.underlying ?? cfg.underlyings[0] ?? "SOL").trim().toUpperCase();
    if (!cfg.underlyings.includes(underlying)) {
      return reply.code(400).send({ error: `unknown underlying; expected one of ${cfg.underlyings.join(",")}` });
    }
    return orchestrator.getSurface(underlying, q.expiry);
  });
  app.get("/api/lasting", async () => orchestrator.lasting.snapshot(Date.now()));
  app.get("/api/pair", async (req) => {
    const q = req.query;
    if (!q.pairKey) return { row: null, signal: null };
    const row = orchestrator.fullRows.get(q.pairKey) ?? null;
    const signal = (orchestrator.latest?.signals ?? []).find((s) => s.pairKey === q.pairKey) ?? null;
    return { row, signal, ts: orchestrator.latest?.ts ?? null, usdtUsd: orchestrator.latest?.config.usdtUsd ?? null };
  });
  app.get("/api/history", async (req) => {
    const q = req.query;
    if (!q.pairKey) return { error: "pairKey required" };
    const hours = Math.min(720, Math.max(1, Number(q.hours) || 24));
    const points = storage.getSpreadHistory(q.pairKey, Date.now() - hours * 36e5);
    return { pairKey: q.pairKey, hours, points };
  });
  app.get("/api/callput-fills", async (req) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const rec = deps.callputFills;
    return rec ? { enabled: true, lastError: rec.lastError, summary: summarizeCallputFills(rec.latest(500)), records: rec.latest(limit) } : { enabled: false, lastError: null, summary: null, records: [] };
  });
  app.get("/api/listing-watch", async (req) => {
    const snap = deps.listingWatch?.snapshot();
    if (!snap) return { disabled: true };
    const all = req.query.all === "1";
    const t = { minStrikes: cfg.volGapMinStrikes, minVolGap: cfg.volGapMinVols, minCrossPct: cfg.volGapMinCrossPct };
    return { ...snap, thresholds: t, gaps: all ? snap.gaps : snap.gaps.filter((g) => passesVolGap(g, t)) };
  });
  app.get("/api/contract-watch", async () => deps.contractWatch?.snapshot() ?? { venue: null, values: {}, lastPollAt: null, lastError: "disabled" });
  app.get("/api/olive-pools", async () => ({ pools: deps.olivePools?.latest() ?? [], thresholdUsd: cfg.olivePoolAlertUsd }));
  app.post("/api/derive-account", async (req, reply) => {
    const b2 = req.body ?? {};
    const [method, params] = typeof b2.wallet === "string" && /^0x[0-9a-fA-F]{40}$/.test(b2.wallet) ? ["get_subaccounts", { wallet: b2.wallet }] : Number.isSafeInteger(b2.subaccountId) && b2.subaccountId > 0 ? ["margin_watch", { subaccount_id: b2.subaccountId }] : [null, null];
    if (!method) return reply.code(400).send({ error: "wallet (0x\u2026 address) or subaccountId required" });
    try {
      const r = await fetch(`${cfg.deriveBaseUrl}/public/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(1e4)
      });
      const j = await r.json();
      if (!r.ok || j.error) return reply.code(502).send({ error: `derive ${method}: ${j.error?.message ?? `HTTP ${r.status}`}` });
      return { result: j.result };
    } catch (e) {
      return reply.code(502).send({ error: `derive ${method}: ${e instanceof Error ? e.message : String(e)}` });
    }
  });
  app.get("/api/held-rows", async (req) => {
    const want = String(req.query.c ?? "").split(",").map((s) => /^([A-Z0-9]+)-(\d{8})-(\d+(?:\.\d+)?)-([CP])$/.exec(s.trim())).filter((m) => m != null).slice(0, 50).map((m) => ({ underlying: m[1], date: m[2], strike: Number(m[3]), kind: m[4] === "C" ? "call" : "put" }));
    const rows = (orchestrator.latest?.rows ?? []).filter(
      (r) => want.some((w) => r.underlying === w.underlying && r.kind === w.kind && r.strike === w.strike && r.expiryDate.replace(/-/g, "") === w.date)
    );
    return { ts: orchestrator.latest?.ts ?? null, rows };
  });
  app.get("/api/rfq-candidates", async (req, reply) => {
    const q = req.query;
    const underlying = q.underlying ? q.underlying.trim().toUpperCase() : null;
    if (underlying != null && !cfg.underlyings.includes(underlying)) {
      return reply.code(400).send({ error: `unknown underlying (configured: ${cfg.underlyings.join(", ")})` });
    }
    const size = q.size === void 0 ? 10 : Number(q.size);
    if (!(Number.isFinite(size) && size > 0 && size <= 1e5)) return reply.code(400).send({ error: "size must be a positive number of contracts" });
    return orchestrator.rfqCandidates(underlying, size);
  });
  app.get("/api/rfq-flips", async () => deps.flips?.latest() ?? { ts: null, flips: [], lastError: "disabled" });
  app.get("/api/rfq-prints", async (req, reply) => {
    const q = req.query;
    const underlying = q.underlying ? q.underlying.trim().toUpperCase() : null;
    if (underlying != null && !cfg.underlyings.includes(underlying)) {
      return reply.code(400).send({ error: `unknown underlying (configured: ${cfg.underlyings.join(", ")})` });
    }
    const src = deps.rfqPrints;
    if (!src) return { prints: [], summary: [], lastPollAt: null, lastError: "disabled" };
    const prints = src.list(underlying);
    return { prints: prints.slice(0, 200), summary: summarizeRfqPrints(prints), lastPollAt: src.lastPollAt, lastError: src.lastError };
  });
  app.get("/api/parity", async (req, reply) => {
    const q = req.query;
    const underlying = (q.underlying ?? "").trim().toUpperCase();
    if (q.underlying !== void 0 && !cfg.underlyings.includes(underlying)) {
      return reply.code(400).send({ error: `unknown underlying (configured: ${cfg.underlyings.join(", ")})` });
    }
    const all = orchestrator.latest?.parity ?? [];
    return { ts: orchestrator.latest?.ts ?? null, parity: q.underlying !== void 0 ? all.filter((p) => p.underlying === underlying) : all };
  });
  const episodeSummaryCache = /* @__PURE__ */ new Map();
  app.get("/api/episodes/summary", async (req) => {
    const q = req.query;
    const days = Math.min(90, Math.max(1, Number(q.days) || 7));
    const compute = () => {
      const sinceTs = Date.now() - days * 864e5;
      const open = orchestrator.episodes.snapshotOpen();
      return summarizeStoredEpisodes(storage, sinceTs, open, cfg.pollIntervalMs * 1.5, void 0, void 0, flickerGapMs(cfg.pollIntervalMs)).then((rows) => ({
        days,
        sinceTs,
        pollIntervalMs: cfg.pollIntervalMs,
        trackingSinceTs: orchestrator.startedAt,
        openCount: open.length,
        rows
      }));
    };
    const hit = episodeSummaryCache.get(days);
    if (!hit) {
      const entry = { at: Date.now(), body: compute(), refreshing: false };
      episodeSummaryCache.set(days, entry);
      entry.body.catch(() => {
        if (episodeSummaryCache.get(days) === entry) episodeSummaryCache.delete(days);
      });
      return entry.body;
    }
    if (Date.now() - hit.at >= EPISODE_SUMMARY_CACHE_MS && !hit.refreshing) {
      hit.refreshing = true;
      const next = compute();
      next.then(
        () => episodeSummaryCache.set(days, { at: Date.now(), body: next, refreshing: false }),
        () => {
          hit.refreshing = false;
        }
      );
    }
    return hit.body;
  });
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  let loopWindow = null;
  const loopTimer = setInterval(() => {
    loopWindow = {
      p50Ms: Math.round(loopDelay.percentile(50) / 1e6),
      p99Ms: Math.round(loopDelay.percentile(99) / 1e6),
      maxMs: Math.round(loopDelay.max / 1e6)
    };
    loopDelay.reset();
  }, 6e4);
  loopTimer.unref();
  app.addHook("onClose", async () => {
    clearInterval(loopTimer);
    loopDelay.disable();
  });
  app.get("/api/health", async () => {
    const latest = orchestrator.latest;
    const oliveRealtime = olive?.getRealtimeHealth() ?? latest?.realtime ?? null;
    const rollup = buildHealthRollup({
      health: latest?.health ?? null,
      realtime: oliveRealtime,
      oliveCaveats: latest?.oliveCaveats ?? [],
      pollIntervalMs: cfg.pollIntervalMs,
      now: Date.now()
    });
    return {
      ...rollup,
      health: latest?.health ?? null,
      oliveDetail: null,
      oliveRealtime,
      config: overviewConfig,
      runtime: {
        eventLoopLastMinute: loopWindow,
        cycleStepsMs: orchestrator.lastCycleSteps,
        quietUnderlyings: orchestrator.quietUnderlyings(),
        heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1048576),
        rssMb: Math.round(process.memoryUsage.rss() / 1048576)
      }
    };
  });
  const clients = /* @__PURE__ */ new Map();
  const kpiByCycle = /* @__PURE__ */ new WeakMap();
  const kpiOf = (latest) => {
    let k = kpiByCycle.get(latest);
    if (!k) {
      k = buildKpis(latest.signals);
      kpiByCycle.set(latest, k);
    }
    return k;
  };
  const cycleMessage = (latest, underlying) => JSON.stringify({
    type: "cycle",
    ...metaOf(latest),
    kpi: kpiOf(latest),
    underlying,
    rows: latest.rows.filter((r) => r.underlying === underlying),
    signals: latest.signals.filter((s) => s.underlying === underlying)
  });
  const digestMessage = (latest) => JSON.stringify({
    type: "cycle",
    ...metaOf(latest),
    kpi: kpiOf(latest),
    underlying: null,
    rows: [],
    signals: []
  });
  app.get("/ws", { websocket: true }, (socket) => {
    const state = { underlying: null, lagging: 0 };
    clients.set(socket, state);
    const latest = orchestrator.latest;
    if (latest) sendOrSkip(socket, state, digestMessage(latest));
    socket.on("message", (data) => {
      const sub = clients.get(socket);
      if (!sub) return;
      try {
        const msg = JSON.parse(String(data));
        if (msg?.type !== "subscribe") return;
        const u = typeof msg.underlying === "string" ? msg.underlying.trim().toUpperCase() : "";
        if (!cfg.underlyings.includes(u)) return;
        sub.underlying = u;
        const cur = orchestrator.latest;
        if (cur) sendOrSkip(socket, sub, cycleMessage(cur, u));
      } catch {
      }
    });
    socket.on("close", () => clients.delete(socket));
    socket.on("error", () => clients.delete(socket));
  });
  orchestrator.on("cycle", (payload) => {
    const digest = digestMessage(payload);
    const byUnderlying = /* @__PURE__ */ new Map();
    for (const [socket, sub] of clients) {
      if (socket.readyState !== socket.OPEN) continue;
      if (!sub.underlying) {
        sendOrSkip(socket, sub, digest);
        continue;
      }
      let msg = byUnderlying.get(sub.underlying);
      if (msg == null) {
        msg = cycleMessage(payload, sub.underlying);
        byUnderlying.set(sub.underlying, msg);
      }
      sendOrSkip(socket, sub, msg);
    }
  });
  const here = dirnameOf(import.meta.url);
  const webDist = [resolve(here, "../../../web/dist"), resolve(here, "../../web/dist")].find((p) => existsSync3(p)) ?? "";
  if (existsSync3(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      cacheControl: false,
      setHeaders: (res, path) => {
        res.setHeader("cache-control", /[\\/]assets[\\/]/.test(path) ? "public, max-age=31536000, immutable" : "no-cache");
      }
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api") || req.url === "/ws") {
        reply.status(404).send({ error: "not found" });
      } else {
        reply.sendFile("index.html");
      }
    });
  }
  return app;
}
function dirnameOf(url) {
  return join2(fileURLToPath(url), "..");
}

// src/contractWatch.ts
import { existsSync as existsSync4, readFileSync as readFileSync3, writeFileSync as writeFileSync3 } from "node:fs";
var IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
var ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
var SEL = { owner: "0x8da5cb5b", implementation: "0x5c60da1b", getMinDelay: "0xf27a0c92", getThreshold: "0xe75235b8", getOwners: "0xa0e67e2b", nonce: "0xaffed0e0" };
var HYPERCALL_CONTRACTS = {
  Exchange: "0xE6b7FaA216cabb2b38B392f577C9c826378b2240",
  OptionRegistry: "0x8C8efdd5F78C25215d03c8BbD5D1f6f0F1BB0598",
  AccountBeacon: "0x1b96D6a48d1fB34dC45953697414656D2851Ca93",
  OptionTokenBeacon: "0xfb320352B25Dba7f139EA9Bf8966891CCa12dC35",
  Factory: "0x2CeeAC2E032e4cCb05FF744619BfAb8cC75efE1b",
  Timelock: "0x96f17e6f7269cA4300a391514c109eBA70661674",
  AdminSafe: "0xF741246D2e0ADD4EFa7e88BE0961cccf3562b502",
  /** ProxyAdmins read from the proxies' EIP-1967 admin slots on 2026-12-06 (not in the docs). */
  ExchangeProxyAdmin: "0xab789b8c83d038b3551a01c35690d0d072f65eb9",
  RegistryProxyAdmin: "0x01893056b469f972c33ff4b9810341d897affeb7"
};
function hypercallChecks(includeSafeNonce = true) {
  const c = HYPERCALL_CONTRACTS;
  const checks = [
    { key: "exchange.impl", label: "Exchange implementation (the code holding the exchange logic)", target: c.Exchange, read: { kind: "slot", slot: IMPL_SLOT, decode: "address" } },
    { key: "exchange.proxyAdmin", label: "Exchange proxy admin", target: c.Exchange, read: { kind: "slot", slot: ADMIN_SLOT, decode: "address" } },
    { key: "registry.impl", label: "Option Registry implementation", target: c.OptionRegistry, read: { kind: "slot", slot: IMPL_SLOT, decode: "address" } },
    { key: "exchange.proxyAdminOwner", label: "Exchange proxy admin owner", target: c.ExchangeProxyAdmin, read: { kind: "call", data: SEL.owner, decode: "address" } },
    { key: "registry.proxyAdmin", label: "Option Registry proxy admin", target: c.OptionRegistry, read: { kind: "slot", slot: ADMIN_SLOT, decode: "address" } },
    { key: "registry.proxyAdminOwner", label: "Option Registry proxy admin owner", target: c.RegistryProxyAdmin, read: { kind: "call", data: SEL.owner, decode: "address" } },
    { key: "accountBeacon.impl", label: "Account implementation (every user account at once)", target: c.AccountBeacon, read: { kind: "call", data: SEL.implementation, decode: "address" } },
    { key: "accountBeacon.owner", label: "Account beacon owner", target: c.AccountBeacon, read: { kind: "call", data: SEL.owner, decode: "address" } },
    { key: "optionBeacon.impl", label: "Option token implementation", target: c.OptionTokenBeacon, read: { kind: "call", data: SEL.implementation, decode: "address" } },
    { key: "optionBeacon.owner", label: "Option token beacon owner", target: c.OptionTokenBeacon, read: { kind: "call", data: SEL.owner, decode: "address" } },
    { key: "factory.owner", label: "Factory owner", target: c.Factory, read: { kind: "call", data: SEL.owner, decode: "address" } },
    { key: "timelock.minDelay", label: "Timelock minimum delay (seconds)", target: c.Timelock, read: { kind: "call", data: SEL.getMinDelay, decode: "uint" } },
    { key: "safe.threshold", label: "Admin multisig threshold", target: c.AdminSafe, read: { kind: "call", data: SEL.getThreshold, decode: "uint" } },
    { key: "safe.owners", label: "Admin multisig signers", target: c.AdminSafe, read: { kind: "call", data: SEL.getOwners, decode: "addressArray" } }
  ];
  if (includeSafeNonce) checks.push({ key: "safe.nonce", label: "Admin multisig executed transactions", target: c.AdminSafe, read: { kind: "call", data: SEL.nonce, decode: "uint" } });
  return checks;
}
function decodeWord(hex, decode) {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (decode === "address") return "0x" + h.slice(-40).toLowerCase();
  if (decode === "uint") return BigInt("0x" + (h || "0")).toString();
  const n = Number(BigInt("0x" + h.slice(64, 128)));
  return Array.from({ length: n }, (_, i) => "0x" + h.slice(128 + i * 64 + 24, 128 + (i + 1) * 64).toLowerCase()).sort().join(",");
}
function diffSnapshots(prev, next, checks) {
  const out = [];
  for (const c of checks) {
    if (!(c.key in prev) || !(c.key in next)) continue;
    if (prev[c.key] !== next[c.key]) out.push({ key: c.key, label: c.label, from: prev[c.key], to: next[c.key] });
  }
  return out;
}
function formatChanges(venue, changes) {
  const lines = changes.map((c) => c.key === "safe.nonce" ? `\u2022 ${c.label}: ${c.from} \u2192 ${c.to} (${BigInt(c.to) - BigInt(c.from)} new admin transaction(s))` : `\u2022 ${c.label}: ${c.from} \u2192 ${c.to}`);
  const onlyNonce = changes.every((c) => c.key === "safe.nonce");
  return [
    `\u{1F6E1} CONTRACTS \u2014 ${venue} admin ${onlyNonce ? "activity" : "CHANGE"}`,
    ...lines,
    onlyNonce ? "The admin multisig executed transactions; no watched code or key changed." : "\u26A0 Code or control changed \u2014 check the venue\u2019s announcements before adding funds."
  ].join("\n");
}
var ContractWatcher = class {
  constructor(opts) {
    this.opts = opts;
  }
  opts;
  timer = null;
  current = {};
  lastPollAt = null;
  lastError = null;
  async read(c) {
    const params = c.read.kind === "slot" ? [c.target, c.read.slot, "latest"] : [{ to: c.target, data: c.read.data }, "latest"];
    const res = await fetchWithTimeout(this.opts.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: c.read.kind === "slot" ? "eth_getStorageAt" : "eth_call", params })
    });
    const j = await res.json();
    if (typeof j.result !== "string" || j.result === "0x") throw new Error(`${c.key}: ${JSON.stringify(j.error ?? j.result)}`);
    return decodeWord(j.result, c.read.decode);
  }
  loadStored() {
    try {
      return existsSync4(this.opts.stateFile) ? JSON.parse(readFileSync3(this.opts.stateFile, "utf8")) : null;
    } catch {
      return null;
    }
  }
  /** One pass: read every check; a value that fails to read keeps its stored value (no alert on RPC errors). */
  async poll() {
    const stored = this.loadStored();
    const next = { ...stored ?? {} };
    const errors = [];
    for (const c of this.opts.checks) {
      try {
        next[c.key] = await this.read(c);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    this.lastPollAt = Date.now();
    this.lastError = errors.length ? errors.join("; ") : null;
    this.current = next;
    if (!stored) {
      writeFileSync3(this.opts.stateFile, JSON.stringify(next, null, 1));
      return [];
    }
    const changes = diffSnapshots(stored, next, this.opts.checks);
    if (changes.length === 0 || await this.opts.notify(formatChanges(this.opts.venue, changes))) {
      writeFileSync3(this.opts.stateFile, JSON.stringify(next, null, 1));
    }
    return changes;
  }
  snapshot() {
    return { venue: this.opts.venue, values: this.current, lastPollAt: this.lastPollAt, lastError: this.lastError };
  }
  start() {
    const run = () => {
      void this.poll().catch((err) => {
        this.lastError = err instanceof Error ? err.message : String(err);
      });
    };
    run();
    this.timer = setInterval(run, this.opts.intervalMs);
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
};

// src/index.ts
async function main() {
  const cfg = loadConfig();
  const storage = new SqliteStorage(join3(cfg.dataDir, "options-arb.db"));
  const derive = new DeriveAdapter({
    baseUrl: cfg.deriveBaseUrl,
    legacyUrl: cfg.deriveLegacyUrl,
    bookSource: cfg.deriveBookSource
  });
  const oliveRealtime = cfg.oliveRealtimeEnabled ? new OliveRealtimeClient({
    url: cfg.oliveRealtimeUrl,
    maxSpotAgeMs: cfg.oliveRealtimeMaxSpotAgeMs
  }) : void 0;
  const olive = new OliveAdapter({
    apiBase: cfg.oliveApiBase,
    apiKey: cfg.oliveApiKey,
    mode: cfg.oliveMode,
    staleMs: cfg.oliveStaleMs,
    rpcUrl: cfg.solanaRpcUrl,
    tokenRateApr: cfg.oliveTokenRateApr,
    usdcRateApr: cfg.oliveUsdcRateApr,
    rateOverrides: cfg.oliveRateOverrides,
    oliveMaxTenorDays: cfg.oliveMaxTenorDays,
    volOverrides: cfg.oliveVolOverrides,
    symbolMap: cfg.oliveSymbolMap,
    strikeBoundSigmas: cfg.oliveStrikeBoundSigmas,
    curveShape: cfg.oliveRateCurveShape,
    realtime: oliveRealtime,
    realtimeMaxSpotAgeMs: cfg.oliveRealtimeMaxSpotAgeMs
  });
  const extraAdapters = {
    coincall: () => new CoincallAdapter(cfg.coincallBaseUrl),
    hypercall: () => new HypercallAdapter(cfg.hypercallBaseUrl),
    callput: () => new CallputAdapter(cfg.callputFeedUrl, cfg.callputMinIntervalMs),
    deribit: () => new DeribitAdapter(cfg.deribitBaseUrl),
    okx: () => new OkxAdapter(cfg.okxBaseUrl),
    gate: () => new GateAdapter(cfg.gateBaseUrl),
    paradex: () => new ParadexAdapter(cfg.paradexBaseUrl),
    aevo: () => new AevoAdapter(cfg.aevoBaseUrl)
  };
  const extraVenues = cfg.extraVenues.map((v) => extraAdapters[v]());
  const alerter = new Alerter(cfg);
  const listingWatch = cfg.listingWatch ? new ListingWatcher({
    stateFile: join3(cfg.dataDir, "listing-watch.json"),
    venues: LISTING_VENUES.filter((v) => cfg.listingWatchVenues.includes(v)),
    tracked: cfg.underlyings,
    listingIntervalMs: cfg.listingWatchMs,
    minStrikes: cfg.volGapMinStrikes,
    minVolGap: cfg.volGapMinVols,
    minCrossPct: cfg.volGapMinCrossPct,
    sustainCycles: cfg.volGapSustainCycles,
    cooldownMs: cfg.volGapCooldownMs,
    maxLogMoneyness: cfg.volGapMaxLogMoneyness,
    notify: (t) => alerter.notify(t)
  }) : null;
  const orchestrator = new Orchestrator(cfg, derive, olive, storage, alerter, extraVenues, listingWatch ?? void 0, new UsdtRate());
  const olivePools = cfg.olivePoolWatch ? new OlivePoolWatcher({ thresholdUsd: cfg.olivePoolAlertUsd, sweepIntervalMs: cfg.olivePoolSweepMs, tracked: cfg.underlyings, sessionBound: cfg.stockUnderlyings, notify: (t) => alerter.notify(t), spacingMs: 500 }) : null;
  const callputFills = cfg.callputRecorder ? new CallputRecorder({ rpcUrl: cfg.callputRpcUrl, feedUrl: cfg.callputFeedUrl, file: join3(cfg.dataDir, "callput-fills.jsonl"), pollMs: cfg.callputRecorderPollMs }) : null;
  const contractWatch = cfg.contractWatch ? new ContractWatcher({ venue: "Hypercall", rpcUrl: cfg.hyperEvmRpcUrl, checks: hypercallChecks(cfg.contractWatchSafeNonce), stateFile: join3(cfg.dataDir, "contract-watch-hypercall.json"), intervalMs: cfg.contractWatchMs, notify: (t) => alerter.notify(t) }) : null;
  const okxAdapter = extraVenues.find((a) => a instanceof OkxAdapter);
  const rfqPrints = cfg.rfqPrints ? new RfqPrints({
    derive,
    okx: okxAdapter,
    deriveUnderlyings: () => orchestrator.venueUnderlyings("derive"),
    spots: () => orchestrator.latest?.spots ?? {},
    pairKeyFor: (venue, id) => orchestrator.pairKeyFor(venue, id)
  }) : null;
  const flips = cfg.rfqPrints ? new FlipWatch({ source: derive, alertMinUsdc: cfg.flipAlertMinUsdc, notify: (t) => alerter.notify(t) }) : null;
  if (flips) {
    orchestrator.on("cycle", () => {
      setImmediate(() => {
        flips.observe(orchestrator.fullRows.values(), orchestrator.pricing()).catch((err) => {
          console.warn("[flips] failed:", err instanceof Error ? err.message : err);
        });
      });
    });
  }
  const app = await buildServer({ cfg, orchestrator, storage, olive, olivePools: olivePools ?? void 0, callputFills: callputFills ?? void 0, contractWatch: contractWatch ?? void 0, listingWatch: listingWatch ?? void 0, rfqPrints: rfqPrints ?? void 0, flips: flips ?? void 0 });
  await app.listen({ port: cfg.port, host: cfg.host });
  console.log(`[options-arb] API + WS listening on http://${cfg.host}:${cfg.port}`);
  console.log(`[options-arb] underlyings=${cfg.underlyings.join(",")} venues=derive,olive${cfg.extraVenues.map((v) => `,${v}`).join("")} poll=${cfg.pollIntervalMs}ms threshold=${cfg.ivSpreadThresholdVols} vol pts`);
  if (cfg.alertsEnabled && cfg.alertWebhookUrl) {
    console.log(`[options-arb] webhook alerts enabled (cooldown ${cfg.alertCooldownMs}ms)`);
  }
  orchestrator.start();
  oliveRealtime?.start();
  olivePools?.start();
  callputFills?.start();
  contractWatch?.start();
  listingWatch?.start();
  rfqPrints?.start();
  if (oliveRealtime) {
    console.log(
      `[options-arb] olive realtime stream on (${cfg.oliveRealtimeUrl}), early re-price trigger ${cfg.oliveRealtimeSpotTriggerPct}%`
    );
  }
  orchestrator.once("cycle", (payload) => {
    console.log(
      `[options-arb] first cycle done in ${payload.durationMs}ms: ${payload.rows.length} rows, ${payload.signals.filter((s) => s.isOpportunity).length} opportunities`
    );
    const t0 = Date.now();
    void app.inject({ url: "/api/episodes/summary?days=7" }).then((r) => console.log(`[options-arb] episode summary warmed in ${Date.now() - t0}ms (HTTP ${r.statusCode})`)).catch(() => {
    });
  });
  const shutdown = async () => {
    console.log("[options-arb] shutting down\u2026");
    orchestrator.stop();
    oliveRealtime?.stop();
    olivePools?.stop();
    callputFills?.stop();
    contractWatch?.stop();
    listingWatch?.stop();
    rfqPrints?.stop();
    try {
      await app.close();
    } catch {
    }
    storage.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
main().catch((err) => {
  console.error("[options-arb] fatal:", err);
  process.exit(1);
});
//# sourceMappingURL=index.mjs.map
