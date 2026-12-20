import type {
  IVSurfacePoint,
  OptionInstrument,
  OptionQuote,
  OptionsVenueAdapter,
  Venue,
  VenueHealth,
} from '@options-arb/shared';
import { HealthTracker, RateLimiter, fetchWithTimeout } from '../util';

/**
 * Paradex dated options — public REST, no key (verified live from the US
 * host 2026-11-06, DATA_SOURCES.md rows 65-68).
 *  - GET /v1/markets (cached 10 min) → symbol BTC-USD-10NOV26-65000-C,
 *    base_currency, option_type CALL|PUT, strike_price, expiry_at (ms),
 *    settlement_currency USDC, funding_period_hours 0 (dated), trading_mode.
 *  - GET /v1/markets/summary?market=ALL → bid/ask (USD per 1 coin),
 *    bid_size/ask_size (coin), mark_price, mark_iv (fraction),
 *    underlying_price (spot). One read shared by every underlying per cycle.
 *  - A market's expiry is its own `expiry_at`, not a fixed hour per family:
 *    crypto 08:00 UTC; equities, ANT and US500/US100 moved from 16:00 to
 *    21:00 UTC (18:00 on 2026-12-24) between 2026-11-22 and 2026-12-09, CL
 *    19:30, XAU 18:30 (rows 96, 105); New York's calendar: holiday weeks expire the day before
 *    (Dec 24 at the 13:00 ET close), 20:00 UTC under US daylight time. Read: crypto BTC ETH SOL
 *    HYPE ZEC NEAR STRK, equities META NVDA SPCX MU MSTR TSLA LLY ANT AAPL AMZN MSFT AMD SNDK NET
 *    NKE BB (row 112), indices US500 US100, CL for
 *    the app's WTI row and XAU for its XAUT row (both flagged wrapper_basis:
 *    Paradex's oracle is not Derive's assigned future / the XAUT token). All
 *    settle in USDC on a 30-min TWAP of Paradex's spot oracle (row 96).
 *  - Empty side = "" (bid and size both blank). RFQ_ONLY markets have no book.
 */

export const PARADEX_BASE_URL = 'https://api.prod.paradex.trade/v1';
export interface ParadexBase {
  /** Paradex base_currency / symbol prefix. */
  base: string;
  flags?: string[];
}
const b = (base: string, flags?: string[]): ParadexBase => ({ base, ...(flags ? { flags } : {}) });
/** App underlying → Paradex option family. */
export const PARADEX_BASES: Record<string, ParadexBase> = {
  BTC: b('BTC'), ETH: b('ETH'), SOL: b('SOL'), HYPE: b('HYPE'), ZEC: b('ZEC'), NEAR: b('NEAR'),
  META: b('META'), NVDA: b('NVDA'), SPCX: b('SPCX'), MU: b('MU'), MSTR: b('MSTR'), TSLA: b('TSLA'), LLY: b('LLY'), ANT: b('ANT'),
  // Listed by 2026-12-16 (row 112). AAPL AMZN MSFT AMD SNDK pair with Hypercall; NET NKE BB STRK are Paradex-only.
  AAPL: b('AAPL'), AMZN: b('AMZN'), MSFT: b('MSFT'), AMD: b('AMD'), SNDK: b('SNDK'),
  NET: b('NET'), NKE: b('NKE'), BB: b('BB'), STRK: b('STRK'),
  // PLTR and DELL pair with Hypercall (row 117).
  PLTR: b('PLTR'), DELL: b('DELL'),
  US500: b('US500'), US100: b('US100'),
  WTI: b('CL', ['wrapper_basis']),
  XAUT: b('XAU', ['wrapper_basis']),
};
const MARKETS_CACHE_TTL_MS = 10 * 60_000;
/** The ALL summary is one budgeted read; underlyings in the same cycle share it. */
const SUMMARY_TTL_MS = 5_000;
// The ALL summary is ~9.7 MB (16.8k markets; ~1.4 s from the VPS, 2026-12-19): the default 8 s deadline
// also ran while our own event loop was busy, timing out bodies that had arrived (~22 failed chains a minute).
const SUMMARY_FETCH_TIMEOUT_MS = 25_000;
// A fractional strike is written with an underscore (BB-USD-17DEC26-11_5-C, NEAR-…-1_6-P); the strike
// itself is read from strike_price (row 112).
const NAME_RE = /^([A-Z0-9]+)-USD-(\d{1,2})([A-Z]{3})(\d{2})-([\d._]+)-([CP])$/;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

interface RawMarket { symbol?: string; base_currency?: string; asset_kind?: string; option_type?: string; strike_price?: string; expiry_at?: number; funding_period_hours?: number; trading_mode?: string; settlement_currency?: string }
interface RawSummary { symbol?: string; bid?: string; bid_size?: string; ask?: string; ask_size?: string; mark_price?: string; mark_iv?: string; underlying_price?: string; created_at?: number; delta?: string; greeks?: { gamma?: string; vega?: string; theta?: string; rho?: string } }

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
const pos = (v: unknown): number | null => {
  const n = num(v);
  return n != null && n > 0 ? n : null;
};

export function parseParadexMarket(m: RawMarket, underlying: string): OptionInstrument | null {
  const spec = PARADEX_BASES[underlying];
  const n = m.symbol ? NAME_RE.exec(m.symbol) : null;
  if (!spec || !n || n[1] !== spec.base || m.asset_kind !== 'OPTION' || m.base_currency !== spec.base) return null;
  if (num(m.funding_period_hours) !== 0 || m.trading_mode === 'RFQ_ONLY') return null;
  const expiryTs = num(m.expiry_at);
  const strike = num(m.strike_price);
  const month = MONTHS.indexOf(n[3]!);
  if (expiryTs == null || strike == null || month < 0) return null;
  // The name's date must be the market's own expiry date; the hour is whatever Paradex set (row 105).
  const d = new Date(expiryTs);
  if (d.getUTCFullYear() !== 2000 + Number(n[4]) || d.getUTCMonth() !== month || d.getUTCDate() !== Number(n[2])) return null;
  return {
    venue: 'paradex',
    instrumentId: m.symbol!,
    underlying,
    expiryTs,
    expiryDate: new Date(expiryTs).toISOString().slice(0, 10).replace(/-/g, ''),
    strike,
    kind: m.option_type === 'CALL' ? 'call' : 'put',
  };
}

// One ALL summary (~9 MB) and one market list serve every underlying in a cycle: index and parse
// each once per read, not once per underlying.
const summaryIndex = new WeakMap<RawSummary[], Map<string | undefined, RawSummary>>();
const parsedMarkets = new WeakMap<RawMarket[], Map<string, OptionInstrument[]>>();

function instrumentsFor(markets: RawMarket[], underlying: string): OptionInstrument[] {
  let byUnderlying = parsedMarkets.get(markets);
  if (!byUnderlying) parsedMarkets.set(markets, (byUnderlying = new Map()));
  let list = byUnderlying.get(underlying);
  if (!list) {
    list = [];
    for (const m of markets) {
      const inst = parseParadexMarket(m, underlying);
      if (inst) list.push(inst);
    }
    byUnderlying.set(underlying, list);
  }
  return list;
}

export function mapParadexChain(markets: RawMarket[], summary: RawSummary[], underlying: string, now: number): { instruments: OptionInstrument[]; quotes: OptionQuote[] } {
  let bySymbol = summaryIndex.get(summary);
  if (!bySymbol) summaryIndex.set(summary, (bySymbol = new Map(summary.map((s) => [s.symbol, s]))));
  const flags = PARADEX_BASES[underlying]?.flags;
  const instruments: OptionInstrument[] = [];
  const quotes: OptionQuote[] = [];
  for (const parsed of instrumentsFor(markets, underlying)) {
    const s = bySymbol.get(parsed.instrumentId);
    if (!s) continue;
    const inst = { ...parsed };
    const bid = pos(s.bid);
    const ask = pos(s.ask);
    instruments.push(inst);
    quotes.push({
      venue: 'paradex',
      instrumentId: inst.instrumentId,
      ts: num(s.created_at) ?? now,
      bid,
      bidSize: bid != null ? num(s.bid_size) ?? 0 : null,
      ask,
      askSize: ask != null ? num(s.ask_size) ?? 0 : null,
      mark: pos(s.mark_price),
      indexPrice: pos(s.underlying_price),
      iv: pos(s.mark_iv),
      ivSource: 'market',
      greeks: { delta: num(s.delta), gamma: num(s.greeks?.gamma), vega: num(s.greeks?.vega), theta: num(s.greeks?.theta), rho: num(s.greeks?.rho) },
      source: 'paradex:rest',
      ...(flags?.length ? { flags: [...flags] } : {}),
    });
  }
  return { instruments, quotes };
}

export class ParadexAdapter implements OptionsVenueAdapter {
  readonly venue: Venue = 'paradex';
  private readonly health = new HealthTracker('paradex', 'paradex:rest', 90_000);
  // Far under the documented 1500 req / min per IP.
  private readonly limiter = new RateLimiter(200, 10_000, 10);
  private markets: { ts: number; list: RawMarket[] } | null = null;
  private marketsRead: Promise<RawMarket[]> | null = null;
  private summary: { ts: number; read: Promise<RawSummary[]> } | null = null;

  constructor(private readonly baseUrl: string = PARADEX_BASE_URL) {}

  getHealth(): VenueHealth {
    return this.health.snapshot();
  }

  private async get<T>(path: string, timeoutMs?: number): Promise<T> {
    await this.limiter.acquire();
    const res = await fetchWithTimeout(`${this.baseUrl}${path}`, { headers: { Accept: 'application/json' } }, timeoutMs);
    if (!res.ok) throw new Error(`Paradex ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  /**
   * One shared read: every underlying asked at once when the cache expired (~22 reads queued behind
   * the 10-per-10 s limiter, past the chain deadline). An expired list keeps serving while it refreshes.
   */
  private async marketList(): Promise<RawMarket[]> {
    if (this.markets && Date.now() - this.markets.ts < MARKETS_CACHE_TTL_MS) return this.markets.list;
    if (!this.marketsRead) {
      this.marketsRead = this.get<{ results?: RawMarket[] }>('/markets')
        .then(({ results }) => {
          this.markets = { ts: Date.now(), list: results ?? [] };
          return this.markets.list;
        })
        .finally(() => {
          this.marketsRead = null;
        });
    }
    if (this.markets) {
      this.marketsRead.catch(() => undefined);
      return this.markets.list;
    }
    return this.marketsRead;
  }

  private summaryAll(): Promise<RawSummary[]> {
    if (this.summary && Date.now() - this.summary.ts < SUMMARY_TTL_MS) return this.summary.read;
    const read = this.get<{ results?: RawSummary[] }>('/markets/summary?market=ALL', SUMMARY_FETCH_TIMEOUT_MS).then((r) => r.results ?? []);
    this.summary = { ts: Date.now(), read };
    read.catch(() => (this.summary = null));
    return read;
  }

  async getChain(underlying: string): Promise<{ instruments: OptionInstrument[]; quotes: OptionQuote[] }> {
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

  async getInstruments(underlying: string): Promise<OptionInstrument[]> {
    return (await this.getChain(underlying)).instruments;
  }

  async getTicker(instrumentId: string): Promise<OptionQuote | null> {
    const base = NAME_RE.exec(instrumentId)?.[1];
    const underlying = Object.entries(PARADEX_BASES).find(([, b]) => b.base === base)?.[0];
    if (!underlying) return null;
    return (await this.getChain(underlying)).quotes.find((q) => q.instrumentId === instrumentId) ?? null;
  }

  async getIVSurface(underlying: string): Promise<IVSurfacePoint[]> {
    const { instruments, quotes } = await this.getChain(underlying);
    const byId = new Map(quotes.map((q) => [q.instrumentId, q]));
    return instruments.flatMap((i) => {
      const q = byId.get(i.instrumentId);
      return q?.iv != null ? [{ venue: 'paradex' as const, underlying, expiryTs: i.expiryTs, strike: i.strike, iv: q.iv, forward: null, source: 'paradex:rest' }] : [];
    });
  }
}
