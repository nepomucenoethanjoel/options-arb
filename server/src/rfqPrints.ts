import type { RfqPrint, RfqPrintSummary } from '@options-arb/shared';
import { OKX_FAMILIES } from './adapters/okx';

/**
 * Public RFQ / block fills (row 126): evidence of how far from mark makers fill, next to the RFQ tab's
 * prices to beat. Informational and in memory only — never a total, episode, lasting run or alert.
 *  - Derive `public/get_trade_history`: each fill appears twice (maker and taker rows, same trade_id);
 *    the taker row with an `rfq_id` is the requester's side. Rows carry wallet, subaccount and tx hash:
 *    the parser copies named price fields only, so those never leave the response.
 *  - OKX `/api/v5/rfq/public-trades`: block legs with the taker's side; inverse families price in coin
 *    (× spot when read), USD-margined in USD; no mark.
 */

export interface DeriveTradeSource {
  publicTradeHistory(currency: string, pageSize?: number): Promise<unknown>;
}
export interface OkxBlockSource {
  rfqPublicTrades(limit?: number): Promise<unknown>;
  coinPerContract(instId: string): number | null;
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

interface Parsed extends RfqPrint {
  id: string;
}

export function parseDeriveRfqPrints(raw: unknown, underlying: string, pairKeyFor: (id: string) => string | null): Parsed[] {
  const trades = (raw as { trades?: unknown })?.trades;
  if (!Array.isArray(trades)) return [];
  const takers = trades.filter((t): t is Record<string, unknown> => t != null && typeof t === 'object' && str((t as Record<string, unknown>).rfq_id) != null && (t as Record<string, unknown>).liquidity_role === 'taker');
  const legsPerRfq = new Map<string, number>();
  for (const t of takers) legsPerRfq.set(`${t.rfq_id}|${t.timestamp}`, (legsPerRfq.get(`${t.rfq_id}|${t.timestamp}`) ?? 0) + 1);
  const out: Parsed[] = [];
  for (const t of takers) {
    const tradeId = str(t.trade_id);
    const instrumentId = str(t.instrument_name);
    const ts = num(t.timestamp);
    const price = num(t.trade_price);
    const side = t.direction === 'buy' || t.direction === 'sell' ? t.direction : null;
    if (!tradeId || !instrumentId || ts == null || price == null || !(price > 0) || !side) continue;
    const mark = num(t.mark_price);
    const m = mark != null && mark > 0 ? mark : null;
    out.push({
      id: `derive:${tradeId}`,
      venue: 'derive',
      ts,
      underlying,
      instrumentId,
      pairKey: pairKeyFor(instrumentId),
      side,
      price,
      size: num(t.trade_amount),
      mark: m,
      vsMark: m != null ? (price - m) / m : null,
      legs: legsPerRfq.get(`${t.rfq_id}|${t.timestamp}`) ?? 1,
    });
  }
  return out;
}

export function parseOkxRfqPrints(
  raw: unknown,
  spots: Record<string, number | null>,
  coinPerContract: (instId: string) => number | null,
  pairKeyFor: (id: string) => string | null,
): Parsed[] {
  const blocks = (raw as { data?: unknown })?.data;
  if (!Array.isArray(blocks)) return [];
  const byFamily = new Map(Object.entries(OKX_FAMILIES).map(([u, f]) => [f.family, { underlying: u, usd: f.usd }]));
  const out: Parsed[] = [];
  for (const b of blocks as Record<string, unknown>[]) {
    const blockId = str(b?.blockTdId);
    const ts = num(b?.cTime);
    const legs = Array.isArray(b?.legs) ? (b.legs as Record<string, unknown>[]) : [];
    if (!blockId || ts == null) continue;
    for (const l of legs) {
      const instId = str(l?.instId);
      if (!instId || !/-\d{6}-[\d.]+-[CP]$/.test(instId)) continue;
      const fam = byFamily.get(instId.split('-').slice(0, 2).join('-'));
      const px = num(l.px);
      const side = l.side === 'buy' || l.side === 'sell' ? l.side : null;
      if (!fam || px == null || !(px > 0) || !side) continue;
      const fx = fam.usd ? 1 : spots[fam.underlying] ?? null;
      if (fx == null || !(fx > 0)) continue;
      const sz = num(l.sz);
      const per = coinPerContract(instId);
      out.push({
        id: `okx:${blockId}:${str(l.tradeId) ?? instId}`,
        venue: 'okx',
        ts,
        underlying: fam.underlying,
        instrumentId: instId,
        pairKey: pairKeyFor(instId),
        side,
        price: px * fx,
        size: sz != null && per != null ? sz * per : null,
        mark: null,
        vsMark: null,
        legs: legs.length,
        ...(str(b.strategy) ? { strategy: str(b.strategy)! } : {}),
      });
    }
  }
  return out;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function summarizeRfqPrints(prints: RfqPrint[]): RfqPrintSummary[] {
  const groups = new Map<string, RfqPrint[]>();
  for (const p of prints) {
    const k = `${p.venue}|${p.underlying}`;
    const g = groups.get(k);
    if (g) g.push(p);
    else groups.set(k, [p]);
  }
  return [...groups.values()].map((g) => {
    const vs = (side: 'buy' | 'sell') => g.filter((p) => p.side === side && p.vsMark != null).map((p) => p.vsMark!);
    return {
      venue: g[0].venue,
      underlying: g[0].underlying,
      count: g.length,
      buys: g.filter((p) => p.side === 'buy').length,
      sells: g.filter((p) => p.side === 'sell').length,
      medianBuyVsMark: median(vs('buy')),
      medianSellVsMark: median(vs('sell')),
      lastTs: Math.max(...g.map((p) => p.ts)),
    };
  }).sort((a, b) => b.count - a.count);
}

export interface RfqPrintsOptions {
  derive?: DeriveTradeSource;
  okx?: OkxBlockSource;
  /** Underlyings Derive lists now (any Derive leg in the last cycle). */
  deriveUnderlyings: () => string[];
  spots: () => Record<string, number | null>;
  pairKeyFor: (venue: 'derive' | 'okx', instrumentId: string) => string | null;
  pollMs?: number;
  retentionMs?: number;
  cap?: number;
  now?: () => number;
}

const MAX_BACKOFF_MS = 15 * 60_000;

export class RfqPrints {
  private readonly prints = new Map<string, Parsed>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private readonly fails = { derive: 0, okx: 0 };
  private readonly nextAt = { derive: 0, okx: 0 };
  lastPollAt: number | null = null;
  readonly lastError: { derive: string | null; okx: string | null } = { derive: null, okx: null };

  constructor(private readonly opts: RfqPrintsOptions) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  start(): void {
    if (this.timer) return;
    const tick = () => {
      void this.poll().finally(() => {
        if (this.timer) this.timer = setTimeout(tick, this.opts.pollMs ?? 60_000);
      });
    };
    // First read after the first cycle has its rows (pair keys, spots, Derive's listings).
    this.timer = setTimeout(tick, 30_000);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private failed(venue: 'derive' | 'okx', err: unknown): void {
    this.fails[venue] += 1;
    this.lastError[venue] = err instanceof Error ? err.message : String(err);
    this.nextAt[venue] = this.now() + Math.min(MAX_BACKOFF_MS, (this.opts.pollMs ?? 60_000) * 2 ** this.fails[venue]);
  }

  private add(rows: Parsed[]): void {
    for (const r of rows) if (!this.prints.has(r.id)) this.prints.set(r.id, r);
  }

  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.now();
      if (this.opts.derive && now >= this.nextAt.derive) {
        let failed = false;
        for (const u of this.opts.deriveUnderlyings()) {
          try {
            this.add(parseDeriveRfqPrints(await this.opts.derive.publicTradeHistory(u, 100), u, (id) => this.opts.pairKeyFor('derive', id)));
          } catch (err) {
            failed = true;
            this.failed('derive', err);
            break;
          }
        }
        if (!failed) (this.fails.derive = 0), (this.lastError.derive = null);
      }
      if (this.opts.okx && now >= this.nextAt.okx) {
        try {
          const okx = this.opts.okx;
          this.add(parseOkxRfqPrints(await okx.rfqPublicTrades(100), this.opts.spots(), (id) => okx.coinPerContract(id), (id) => this.opts.pairKeyFor('okx', id)));
          this.fails.okx = 0;
          this.lastError.okx = null;
        } catch (err) {
          this.failed('okx', err);
        }
      }
      this.trim(this.now());
      this.lastPollAt = this.now();
    } finally {
      this.running = false;
    }
  }

  private trim(now: number): void {
    const cutoff = now - (this.opts.retentionMs ?? 24 * 3_600_000);
    for (const [id, p] of this.prints) if (p.ts < cutoff) this.prints.delete(id);
    const cap = this.opts.cap ?? 2_000;
    if (this.prints.size > cap) {
      const drop = [...this.prints.values()].sort((a, b) => a.ts - b.ts).slice(0, this.prints.size - cap);
      for (const p of drop) this.prints.delete(p.id);
    }
  }

  /** Newest first. */
  list(underlying: string | null = null): RfqPrint[] {
    return [...this.prints.values()]
      .filter((p) => underlying == null || p.underlying === underlying)
      .sort((a, b) => b.ts - a.ts)
      .map(({ id: _id, ...p }) => p);
  }
}
