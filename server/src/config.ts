import 'dotenv/config';
import { join } from 'node:path';
import type { Venue } from '@options-arb/shared';
import { CALLPUT_EXECUTION_FEE_ETH } from './signals/fees';
import { parsePriceAlerts, type PriceAlertRule } from './priceAlerts';

function str(name: string, def: string): string {
  const v = process.env[name];
  return v != null && v.trim() !== '' ? v.trim() : def;
}

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v == null || v.trim() === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function bool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v == null || v.trim() === '') return def;
  return /^(1|true|yes|on)$/i.test(v.trim());
}

function jsonStringMap(name: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const parsed = JSON.parse(process.env[name] ?? '{}');
    for (const [k, v] of Object.entries(parsed ?? {})) if (typeof v === 'string' && v.trim() !== '') out[k.toUpperCase()] = v.trim().toUpperCase();
  } catch {
    console.warn(`[config] ${name}: not valid JSON — ignored`);
  }
  return out;
}

function list(name: string, def: string[]): string[] {
  const v = process.env[name];
  if (v == null || v.trim() === '') return def;
  return v
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s.length > 0);
}

/** Venues with an adapter that can be enabled via VENUES (Bybit/Binance:
 *  deferred — geo-blocked from the US host, see DATA_SOURCES row 32). */
export const EXTRA_VENUES = ['coincall', 'hypercall', 'callput', 'deribit', 'okx', 'gate', 'paradex', 'aevo'] as const;
export type ExtraVenue = (typeof EXTRA_VENUES)[number];

function extraVenueList(): ExtraVenue[] {
  const requested = list('VENUES', ['COINCALL', 'HYPERCALL', 'CALLPUT', 'DERIBIT', 'OKX', 'GATE', 'PARADEX', 'AEVO']).map((v) => v.toLowerCase());
  const known = requested.filter((v): v is ExtraVenue => (EXTRA_VENUES as readonly string[]).includes(v));
  for (const v of requested) {
    if (!known.includes(v as ExtraVenue) && v !== 'derive' && v !== 'olive') console.warn(`[config] VENUES: no adapter for "${v}" — ignored`);
  }
  return known;
}

export interface AppConfig {
  port: number;
  host: string;
  underlyings: string[];
  pollIntervalMs: number;
  /** Listed venues polled alongside Derive/Olive (VENUES). */
  extraVenues: ExtraVenue[];
  /** Olive pool watcher (OLIVE_POOL_WATCH): sweep interval and the free-capacity alert threshold. */
  olivePoolWatch: boolean;
  olivePoolSweepMs: number;
  olivePoolAlertUsd: number;
  /** One extra venue's whole chain read may take this long before the cycle drops it (VENUE_CHAIN_TIMEOUT_MS). */
  venueChainTimeoutMs: number;
  /** Slow lane (quietLane.ts, row 123): an underlying with no gap for QUIET_HOLD_MINUTES (a day; seeded from stored episodes at start) is read every QUIET_POLL_EVERY-th
   *  cycle (1 = off), after QUIET_WARMUP_MINUTES from start; PRICE_ALERTS underlyings always read. */
  quietPollEvery?: number;
  quietHoldMs?: number;
  quietWarmupMs?: number;
  /** Venues the user cannot trade (REFERENCE_VENUES): quotes carry reference_venue. */
  referenceVenues: Venue[];
  coincallBaseUrl: string;
  hypercallBaseUrl: string;
  callputFeedUrl: string;
  callputMinIntervalMs: number;
  /** Callput request/fill recorder (callputRecorder.ts, row 88): on by default when Callput is a venue. */
  callputRecorder: boolean;
  /** Public RFQ / block fills from Derive and OKX (rfqPrints.ts, row 126), in memory. */
  rfqPrints: boolean;
  /** Derive-flip notices at this estimated total, USDC (rfqFlips.ts, row 128); 0 = off. */
  flipAlertMinUsdc: number;
  /** Hypercall contract admin-change watcher (contractWatch.ts, row 103). */
  contractWatch: boolean;
  contractWatchMs: number;
  /** Also report admin-multisig transactions that change no watched value. */
  contractWatchSafeNonce: boolean;
  /** Listing & vol-gap watcher (listingWatch.ts, row 104). */
  listingWatch: boolean;
  /** Venues whose public listing endpoint is polled for new underlyings (subset of derive, hypercall, deribit, okx, gate). */
  listingWatchVenues: string[];
  listingWatchMs: number;
  /** A 📐 notice needs this many near-money strikes crossing… */
  volGapMinStrikes: number;
  /** …a median gap of at least this many vol points (0.15 = 15 vols)… */
  volGapMinVols: number;
  /** …and a median cross of at least this share of the ask… */
  volGapMinCrossPct: number;
  /** …for this many consecutive cycles; then at most once per cooldown per expiry and venue pair. */
  volGapSustainCycles: number;
  volGapCooldownMs: number;
  volGapMaxLogMoneyness: number;
  hyperEvmRpcUrl: string;
  callputRpcUrl: string;
  callputRecorderPollMs: number;
  deribitBaseUrl: string;
  okxBaseUrl: string;
  gateBaseUrl: string;
  paradexBaseUrl: string;
  aevoBaseUrl: string;

  deriveBaseUrl: string;
  deriveLegacyUrl: string;
  deriveBookSource: 'merge' | 'v3' | 'legacy';
  deriveMaxExpiries: number;
  deriveTakerFeeBps: number;

  oliveApiBase: string;
  oliveApiKey: string;
  oliveMode: 'auto' | 'rest' | 'onchain';
  oliveStaleMs: number;
  solanaRpcUrl: string;
  oliveTokenRateApr: number;
  oliveUsdcRateApr: number;
  /** Manual per-asset vol overrides (JSON), used when on-chain decode is unavailable. */
  oliveVolOverrides: Record<string, number>;
  /** Underlyings that trade only in the NYSE session (STOCK_UNDERLYINGS). */
  stockUnderlyings: string[];
  /** Underlying → Olive market symbol (OLIVE_SYMBOL_MAP JSON merges over DEFAULT_OLIVE_SYMBOL_MAP). */
  oliveSymbolMap: Record<string, string>;
  /** Per-asset fixed rates (JSON {"SOL":{"token":0.1507,"usdc":0.02}}) — rates
   * are per-custody on Olive (verified via their UI 2026-09-27). */
  oliveRateOverrides: Record<string, { token: number; usdc: number }>;
  /** Per-pool AVAILABLE liquidity in USD (JSON {"SOL":4195}), read from
   * Olive's UI pool page. Caps executable size: each call locks 1 underlying,
   * each put locks K USDC of pool collateral. Missing asset = uncapped (flagged). */
  olivePoolLiquidityUsd: Record<string, number>;

  matchExpiryToleranceDays: number;
  matchMaxStrikeRelDist: number;
  oliveMaxTenorDays: number;
  /** Olive strike-band width in sigmas around spot. Docs: K_L = S·e^(−r_USDC·T
   * − n·σ√T), K_U = S·e^(r_TOKEN·T + m·σ√T), n=m=1 — and the live UI DOES
   * enforce it (verified 2026-09-29 against a UI rejection: implied exactly
   * 1.000σ from the upper bound). The 2026-09-28 "not enforced" probe
   * conclusion was wrong; do not disable. */
  oliveStrikeBoundSigmas: number;

  /** Subscribe to Olive's socket.io ticker stream (~1 s Stork spot, vs ~5 s
   * for the market file). One passive connection, like a browser tab. */
  oliveRealtimeEnabled: boolean;
  oliveRealtimeUrl: string;
  /** Re-price early when realtime spot moves ≥ this % from the last cycle's
   * print (0 = disabled). Guarded by a cooldown; Derive's rate limiter still
   * serializes the extra calls. */
  oliveRealtimeSpotTriggerPct: number;
  /** Realtime ticks older than this fall back to the market-file spot. */
  oliveRealtimeMaxSpotAgeMs: number;

  ivSpreadThresholdVols: number;
  minBookSize: number;
  maxRelBookWidth: number;
  nearExpiryDays: number;
  solanaFeeUsdc: number;
  /** Callput keeper execution fee per request, ETH (row 85). */
  callputExecutionFeeEth: number;
  /** Olive option/chooser open fee: min(bps × qty × oracle spot, pct × premium) — pool-admin config (DATA_SOURCES rows 7, 77). */
  oliveFeeNotionalBps: number;
  /** Olive variable-curve shape above the kink — not published in the market file (DATA_SOURCES row 79). */
  oliveRateCurveShape: 'linear' | 'quadratic';
  oliveFeePremiumPct: number;
  capitalBorrowRateApr: number;
  /** Trades expiring within this many days carry no capital drag; 0 charges every trade — row 127. */
  capitalFreeDays: number;
  /** Drag base: 'margin' (long premium + the short's initial margin) or 'collateral' (full collateral) — row 108. */
  capitalBasis: 'margin' | 'collateral';
  /** Hypercall fee, bp of notional; 0 while Hypercall waives fees (rows 38, 108). */
  hypercallFeeBps: number;

  dataDir: string;
  historyRetentionDays: number;
  alertsEnabled: boolean;
  alertWebhookUrl: string;
  alertCooldownMs: number;
  /** Only alert on the two-leg-executable direction (buy Olive / sell Derive). */
  alertsExecutableOnly: boolean;
  /** Telegram Bot API transport (preferred for phone use): both set →
   *  messages post as {chat_id, text}. Create the bot via @BotFather. */
  telegramBotToken: string;
  telegramChatId: string;
  /** Discord channel webhook (Integrations → Webhooks → Copy URL) —
   *  one credential, no bot setup. Preferred transport when set. */
  discordWebhookUrl: string;
  /** Minimum HONEST clip total (USDC — expected/marginal-fill aware, the
   *  same basis the KPI Σ uses) before an opportunity alert fires.
   *  0 = alert on any isOpportunity row (legacy behavior). */
  alertMinTotalUsdc: number;
  /** Maker-quote lane (alerts.ts): single-maker RFQ quotes that cross a clean
   *  book after fees. Own cooldown; never touches headline totals. */
  makerAlertsEnabled: boolean;
  /** Minimum net after fees + capital, USDC per contract. */
  makerAlertMinNetUsdc: number;
  /** > 0: a maker route also clears the per-contract minimum when its net is at least this
   *  fraction of the price paid (cheap underlyings: an ANT option worth $7 can't net $5). */
  makerAlertMinNetPct: number;
  /** Minimum clip total, USDC. */
  makerAlertMinTotalUsdc: number;
  /** > 0: also require the maker quote this many times off its venue's own
   *  model price (bid / model when selling, model / ask when buying). 0 = off. */
  makerAlertMinTheoMultiple: number;
  /** > 0: also require the maker route's net per contract to be at least this many times
   *  the best route on the same contract without a headline-blocking flag (a maker route
   *  with no profitable clean alternative always passes). 0 = off. */
  makerAlertMinCleanMultiple: number;
  makerAlertCooldownMs: number;
  /** Price-level notices (priceAlerts.ts), e.g. "ANT>=150,ANT>=165:add margin,ANT<=100"; empty = off. */
  priceAlerts: PriceAlertRule[];
  /** How far (fraction) the spot must move back past a level before its alert re-arms. */
  priceAlertRearmPct: number;
  /** Lasting-gap lane (lastingWatch.ts, row 110): a notice once a headline gap has stayed open. */
  lastingAlertsEnabled: boolean;
  lastingAlertMinMs: number;
  /** Minimum peak honest total, USDC. */
  lastingAlertMinUsdc: number;
  /** A route alerted this recently is not alerted again by a new run. */
  lastingRealertMs: number;
  /** RFQ maker runs qualify after this (they reprice in minutes). */
  lastingMakerMinMs: number;
  /** A run peaking at this honest total qualifies on its second cycle (0 = off). */
  lastingInstantUsdc: number;
  /** A run posts only while it pays this on $1,000 of capital (0 = off)… */
  lastingMinPer1000Usdc: number;
  /** …and its clip is worth this now. */
  lastingMinNowUsdc: number;
  /** Where the lane's runs and per-route history are saved (DATA_DIR/lasting.json); null = memory only. */
  lastingStateFile: string | null;
}

/**
 * Underlying → Olive market where the instruments differ (SKHY: same name, still the token): Olive lists tokenized
 * stocks (xStocks) and PAXG gold, the hedge venues list the stock / XAUT.
 * Different instruments — rows carry wrapper_basis (DATA_SOURCES row 63).
 */
export const DEFAULT_OLIVE_SYMBOL_MAP: Record<string, string> = {
  XAUT: 'PAXG', SPY: 'SPYX', QQQ: 'QQQX', TSLA: 'TSLAX', NVDA: 'NVDAX', META: 'METAX', GOOGL: 'GOOGLX', AAPL: 'AAPLX',
  AMZN: 'AMZNX', MSFT: 'MSFTX', COIN: 'COINX', HOOD: 'HOODX', CRCL: 'CRCLX', MU: 'MUX', SKHY: 'SKHY', SPCX: 'SPCXX',
  // Derive and Hypercall list ANT options; Olive's market is ANTX (row 93).
  ANT: 'ANTX',
  // Paradex lists MSTR options (16:00 UTC); Olive's market is MSTRX (row 96).
  MSTR: 'MSTRX',
};

export function loadConfig(): AppConfig {
  let oliveVolOverrides: Record<string, number> = {};
  const raw = process.env.OLIVE_VOL_OVERRIDES;
  if (raw && raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'number' && Number.isFinite(v)) oliveVolOverrides[k.toUpperCase()] = v;
        }
      }
    } catch {
      // leave overrides empty; heuristic vol will be used and flagged
    }
  }

  let oliveRateOverrides: Record<string, { token: number; usdc: number }> = {};
  const rawRates = process.env.OLIVE_RATE_OVERRIDES;
  if (rawRates && rawRates.trim() !== '') {
    try {
      const parsed = JSON.parse(rawRates);
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          const r = v as { token?: unknown; usdc?: unknown };
          if (typeof r?.token === 'number' && typeof r?.usdc === 'number') {
            oliveRateOverrides[k.toUpperCase()] = { token: r.token, usdc: r.usdc };
          }
        }
      }
    } catch {
      // fall back to the global rate pair
    }
  }

  let olivePoolLiquidityUsd: Record<string, number> = {};
  const rawLiq = process.env.OLIVE_POOL_LIQUIDITY_USD;
  if (rawLiq && rawLiq.trim() !== '') {
    try {
      const parsed = JSON.parse(rawLiq);
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) olivePoolLiquidityUsd[k.toUpperCase()] = v;
        }
      }
    } catch {
      // leave empty; sizes stay uncapped and flagged
    }
  }

  const bookSource = str('DERIVE_BOOK_SOURCE', 'merge');
  const oliveMode = str('OLIVE_MODE', 'auto');

  const extraVenues = extraVenueList();
  return {
    port: num('PORT', 8799),
    host: str('HOST', '127.0.0.1'),
    underlyings: list('UNDERLYINGS', ['SOL', 'BTC', 'ETH']),
    pollIntervalMs: Math.max(5000, num('POLL_INTERVAL_MS', 15000)),
    extraVenues,
    referenceVenues: list('REFERENCE_VENUES', []).map((v) => v.toLowerCase() as Venue),
    venueChainTimeoutMs: Math.max(2_000, num('VENUE_CHAIN_TIMEOUT_MS', 12_000)),
    quietPollEvery: Math.max(1, Math.round(num('QUIET_POLL_EVERY', 4))),
    quietHoldMs: Math.max(0, num('QUIET_HOLD_MINUTES', 1440)) * 60_000,
    quietWarmupMs: Math.max(0, num('QUIET_WARMUP_MINUTES', 5)) * 60_000,
    olivePoolWatch: bool('OLIVE_POOL_WATCH', true),
    olivePoolSweepMs: Math.max(60_000, num('OLIVE_POOL_SWEEP_MS', 10 * 60_000)),
    olivePoolAlertUsd: num('OLIVE_POOL_ALERT_USD', 1_000),
    coincallBaseUrl: str('COINCALL_BASE_URL', 'https://api.coincall.com'),
    hypercallBaseUrl: str('HYPERCALL_BASE_URL', 'https://api.hypercall.xyz'),
    deribitBaseUrl: str('DERIBIT_BASE_URL', 'https://www.deribit.com/api/v2'),
    okxBaseUrl: str('OKX_BASE_URL', 'https://www.okx.com'),
    gateBaseUrl: str('GATE_BASE_URL', 'https://api.gateio.ws/api/v4'),
    paradexBaseUrl: str('PARADEX_BASE_URL', 'https://api.prod.paradex.trade/v1'),
    aevoBaseUrl: str('AEVO_BASE_URL', 'https://api.aevo.xyz'),
    callputMinIntervalMs: Math.max(15_000, num('CALLPUT_MIN_INTERVAL_MS', 60_000)),
    callputFeedUrl: str('CALLPUT_FEED_URL', 'https://app.callput.app/snapshots/base/market-data.json'),
    callputRecorder: bool('CALLPUT_RECORDER', extraVenues.includes('callput')),
    rfqPrints: bool('RFQ_PRINTS', true),
    flipAlertMinUsdc: num('FLIP_ALERT_MIN_USDC', 50),
    contractWatch: bool('CONTRACT_WATCH', extraVenues.includes('hypercall')),
    contractWatchMs: num('CONTRACT_WATCH_MS', 120000),
    contractWatchSafeNonce: bool('CONTRACT_WATCH_SAFE_NONCE', true),
    listingWatch: bool('LISTING_WATCH', true),
    listingWatchVenues: list('LISTING_WATCH_VENUES', ['derive', 'hypercall', 'deribit', 'okx', 'gate']).map((v) => v.toLowerCase()),
    listingWatchMs: Math.max(5 * 60_000, num('LISTING_WATCH_MS', 30 * 60_000)),
    volGapMinStrikes: Math.max(1, Math.round(num('VOL_GAP_MIN_STRIKES', 3))),
    volGapMinVols: num('VOL_GAP_MIN_VOLS', 15) / 100,
    volGapMinCrossPct: num('VOL_GAP_MIN_CROSS_PCT', 15) / 100,
    volGapSustainCycles: Math.max(1, Math.round(num('VOL_GAP_SUSTAIN_CYCLES', 4))),
    volGapCooldownMs: Math.max(60_000, num('VOL_GAP_COOLDOWN_MIN', 360) * 60_000),
    volGapMaxLogMoneyness: num('VOL_GAP_MAX_LOG_MONEYNESS', 0.15),
    hyperEvmRpcUrl: str('HYPEREVM_RPC_URL', 'https://rpc.hyperliquid.xyz/evm'),
    callputRpcUrl: str('CALLPUT_RPC_URL', 'https://base-rpc.publicnode.com'),
    callputRecorderPollMs: Math.max(5_000, num('CALLPUT_RECORDER_POLL_MS', 15_000)),

    deriveBaseUrl: str('DERIVE_BASE_URL', 'https://api.derive.xyz/v3'),
    deriveLegacyUrl: str('DERIVE_LEGACY_URL', 'https://api.lyra.finance'),
    deriveBookSource: bookSource === 'v3' || bookSource === 'legacy' ? bookSource : 'merge',
    // 0 = scan every listed expiry (full-chain profit search). A cycle then
    // makes ~2 calls per expiry per asset through the rate limiter (~20-25s).
    deriveMaxExpiries: Math.max(0, Math.round(num('DERIVE_MAX_EXPIRIES', 0))),
    deriveTakerFeeBps: num('DERIVE_TAKER_FEE_BPS', 3),

    oliveApiBase: str('OLIVE_API_BASE', 'https://olive.exchange/api/v1'),
    oliveApiKey: str('OLIVE_API_KEY', 'options-arb-analytics'),
    oliveMode: oliveMode === 'rest' || oliveMode === 'onchain' ? oliveMode : 'auto',
    oliveStaleMs: num('OLIVE_STALE_MS', 60000),
    solanaRpcUrl: str('SOLANA_RPC_URL', 'https://api.mainnet-beta.solana.com'),
    oliveTokenRateApr: num('OLIVE_TOKEN_RATE_APR', 0),
    oliveUsdcRateApr: num('OLIVE_USDC_RATE_APR', 0),
    oliveVolOverrides,
    oliveSymbolMap: { ...DEFAULT_OLIVE_SYMBOL_MAP, ...jsonStringMap('OLIVE_SYMBOL_MAP') },
    stockUnderlyings: list('STOCK_UNDERLYINGS', ['SPY', 'QQQ', 'TSLA', 'NVDA', 'META', 'GOOGL', 'AAPL', 'AMZN', 'MSFT', 'COIN', 'HOOD', 'CRCL', 'MU', 'SKHY', 'SPCX', 'EWY', 'PLTR', 'SNDK', 'DRAM', 'MSTR', 'LLY', 'AMD', 'NET', 'NKE', 'BB', 'DELL']),
    oliveRateOverrides,
    olivePoolLiquidityUsd,

    matchExpiryToleranceDays: Math.max(0, num('MATCH_EXPIRY_TOLERANCE_DAYS', 1)),
    matchMaxStrikeRelDist: num('MATCH_MAX_STRIKE_REL_DIST', 0.02),
    oliveMaxTenorDays: num('OLIVE_MAX_TENOR_DAYS', 365),
    oliveStrikeBoundSigmas: Math.max(1, num('OLIVE_STRIKE_BOUND_SIGMAS', 1)),

    oliveRealtimeEnabled: bool('OLIVE_REALTIME', true),
    oliveRealtimeUrl: str('OLIVE_REALTIME_URL', 'wss://olive.exchange/socket.io/?EIO=4&transport=websocket'),
    oliveRealtimeSpotTriggerPct: Math.max(0, num('OLIVE_REALTIME_SPOT_TRIGGER_PCT', 1)),
    oliveRealtimeMaxSpotAgeMs: Math.max(1000, num('OLIVE_REALTIME_MAX_SPOT_AGE_MS', 10000)),

    ivSpreadThresholdVols: num('IV_SPREAD_THRESHOLD_VOLS', 3),
    minBookSize: num('MIN_BOOK_SIZE', 0.1),
    maxRelBookWidth: num('MAX_REL_BOOK_WIDTH', 0.2),
    nearExpiryDays: num('NEAR_EXPIRY_DAYS', 2),
    solanaFeeUsdc: num('SOLANA_FEE_USDC', 0.05),
    callputExecutionFeeEth: num('CALLPUT_EXECUTION_FEE_ETH', CALLPUT_EXECUTION_FEE_ETH),
    // 5 bp on every non-capped fill since 2026-10-21 11:21 UTC (2.5 bp before) — DATA_SOURCES row 77.
    oliveFeeNotionalBps: num('OLIVE_FEE_NOTIONAL_BPS', 5),
    // Quadratic above the kink since 2026-11-17 10:59 UTC (docs + every state-history bucket) — row 79.
    oliveRateCurveShape: str('OLIVE_RATE_CURVE_SHAPE', 'quadratic') === 'linear' ? 'linear' : 'quadratic',
    oliveFeePremiumPct: num('OLIVE_FEE_PREMIUM_PCT', 10),
    capitalBorrowRateApr: num('CAPITAL_BORROW_RATE_APR', 0.08),
    capitalFreeDays: num('CAPITAL_FREE_DAYS', 14),
    capitalBasis: str('CAPITAL_BASIS', 'margin') === 'collateral' ? 'collateral' : 'margin',
    // Waived: the order ticket reads "Fees 0%" (2026-12-13). Set 6.5 (5 taker + 1.5 settlement) when Hypercall starts charging.
    hypercallFeeBps: num('HYPERCALL_FEE_BPS', 0),

    dataDir: str('DATA_DIR', './data'),
    historyRetentionDays: Math.max(1, num('HISTORY_RETENTION_DAYS', 7)),
    alertsEnabled: bool('ALERTS_ENABLED', false),
    alertWebhookUrl: str('ALERT_WEBHOOK_URL', ''),
    alertCooldownMs: num('ALERT_COOLDOWN_MS', 300000),
    alertsExecutableOnly: bool('ALERTS_EXECUTABLE_ONLY', true),
    telegramBotToken: str('TELEGRAM_BOT_TOKEN', ''),
    telegramChatId: str('TELEGRAM_CHAT_ID', ''),
    discordWebhookUrl: str('DISCORD_WEBHOOK_URL', ''),
    alertMinTotalUsdc: num('ALERT_MIN_TOTAL_USDC', 0),
    makerAlertsEnabled: bool('MAKER_ALERTS', true),
    makerAlertMinNetUsdc: num('MAKER_ALERT_MIN_NET_USDC', 5),
    makerAlertMinNetPct: num('MAKER_ALERT_MIN_NET_PCT', 10) / 100,
    makerAlertMinTotalUsdc: num('MAKER_ALERT_MIN_TOTAL_USDC', 10),
    makerAlertMinTheoMultiple: num('MAKER_ALERT_MIN_THEO_MULTIPLE', 0),
    makerAlertMinCleanMultiple: num('MAKER_ALERT_MIN_CLEAN_MULTIPLE', 2),
    makerAlertCooldownMs: num('MAKER_ALERT_COOLDOWN_MS', 600000),
    priceAlerts: parsePriceAlerts(process.env.PRICE_ALERTS),
    priceAlertRearmPct: num('PRICE_ALERT_REARM_PCT', 1) / 100,
    lastingAlertsEnabled: bool('LASTING_ALERTS', true),
    lastingAlertMinMs: num('LASTING_ALERT_MIN_MINUTES', 5) * 60_000,
    lastingAlertMinUsdc: num('LASTING_ALERT_MIN_USDC', 25),
    lastingRealertMs: num('LASTING_REALERT_MINUTES', 60) * 60_000,
    lastingMakerMinMs: num('LASTING_MAKER_ALERT_MIN_MINUTES', 2) * 60_000,
    lastingInstantUsdc: num('LASTING_ALERT_INSTANT_USDC', 250),
    lastingMinPer1000Usdc: num('LASTING_ALERT_MIN_PER_1000', 2.5),
    lastingMinNowUsdc: num('LASTING_ALERT_MIN_NOW_USDC', 10),
    lastingStateFile: join(str('DATA_DIR', './data'), 'lasting.json'),
  };
}
