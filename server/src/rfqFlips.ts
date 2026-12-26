import { VENUE_ORDER, VENUE_SPECS, type MatchRow, type RfqFlip, type Venue } from '@options-arb/shared';
import { parseDeriveRfqPrints } from './rfqPrints';
import { effectivePrices } from './signals/bestVenue';
import type { VenueFeeModel } from './signals/fees';

/**
 * Flips on Derive (row 128): a book order far enough off its mark that the other side could be done by RFQ on the
 * same venue, so the position opens and closes at once — sell into a high bid after buying by RFQ, or buy a low ask
 * and sell it by RFQ. Derive only: no other venue publishes RFQ fills against a mark, and a venue's own mark alone
 * misleads (Hypercall marked a BTC call at $2,237 with every book near $1,400, 2026-12-26). The RFQ price is an
 * estimate, never a quote; the app sends nothing, and no flip reaches a total, an episode or a lasting run.
 */

/** The book must beat the mark by this much in total, after both fees, before a contract is looked at. */
export const FLIP_MIN_AT_MARK_USDC = 25;
/** RFQ price assumed with no recent fill: this fraction of mark against the requester. */
export const ROUGH_CUSHION = 0.25;
/** No rough estimate under this fraction of spot: a percentage of a near-zero mark says nothing. */
export const ROUGH_MIN_MARK_OF_SPOT = 0.001;
export const FILL_WINDOW_MS = 48 * 3_600_000;
const EVIDENCE_TTL_MS = 10 * 60_000;
const EVIDENCE_RETRY_MS = 60_000;
/** Contracts whose fills are read per cycle, and fills per side checked for other legs (one request each). */
const MAX_READS_PER_CYCLE = 2;
const MAX_FILLS_CHECKED = 3;
const REALERT_MS = 60 * 60_000;
const NOT_A_HEDGE = new Set(['reference_venue', 'indicative_quote', 'wrapper_basis']);

const positive = (v: number | null | undefined): number | null => (v != null && Number.isFinite(v) && v > 0 ? v : null);

/** A single-leg public RFQ fill of the contract: the requester's side and its premium over the mark then. */
export interface FlipFill {
  ts: number;
  side: 'buy' | 'sell';
  vsMark: number;
}

export interface FlipContext {
  fees: Partial<Record<Venue, VenueFeeModel>>;
  spots: Record<string, number | null>;
  now: number;
  staleQuoteMs: number;
  /** Recent single-leg RFQ fills by Derive instrument; undefined = not read yet. */
  fillsFor: (instrumentId: string) => FlipFill[] | undefined;
}

interface Candidate {
  row: MatchRow;
  instrumentId: string;
  direction: RfqFlip['direction'];
  atMarkUsdc: number;
  flip: RfqFlip | null;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function round(v: number, dp = 4): number {
  const k = 10 ** dp;
  return Math.round(v * k) / k;
}

/** Every Derive book order beating its mark by FLIP_MIN_AT_MARK_USDC; `flip` is null where the RFQ estimate does not clear. */
function candidates(rows: Iterable<MatchRow>, ctx: FlipContext): Candidate[] {
  const fee = ctx.fees.derive;
  if (!fee) return [];
  const out: Candidate[] = [];
  for (const row of rows) {
    const leg = row.legs.derive;
    const q = leg?.quote;
    const mark = positive(q?.mark);
    if (!leg || !q || mark == null || row.expiryTs <= ctx.now) continue;
    if ((leg.strikeOffset ?? 0) !== 0 || (leg.expiryOffsetDays ?? 0) !== 0) continue;
    // Cheap pre-filter: nearly every touch is on its own side of the mark.
    if (!((q.bid ?? 0) > mark || (positive(q.ask) ?? Infinity) < mark)) continue;
    const spot = ctx.spots[row.underlying] ?? null;
    const pricing = { fees: ctx.fees, spot, now: ctx.now, staleQuoteMs: ctx.staleQuoteMs };
    const eff = effectivePrices(row, 'derive', pricing);
    const feeCtx = { notional: spot ?? row.strike, underlying: row.underlying, kind: row.kind, strike: row.strike, tteDays: (row.expiryTs - ctx.now) / 86_400_000 };
    for (const direction of ['sell_book', 'buy_book'] as const) {
      const sellBook = direction === 'sell_book';
      const bookEff = sellBook ? eff.sellEff : eff.buyEff;
      const bookPrice = positive(sellBook ? q.bid : q.ask);
      const size = positive(sellBook ? q.bidSize : q.askSize);
      if (bookEff == null || bookPrice == null || size == null) continue;
      const rfqSide = sellBook ? 'buy' : 'sell';
      const orderFees = 2 * fee.perOrder;
      const netAt = (rfqPrice: number) => {
        const f = fee.perContract({ ...feeCtx, legPrice: rfqPrice, side: rfqSide });
        return sellBook ? bookEff - rfqPrice - f : rfqPrice - f - bookEff;
      };
      const atMarkUsdc = netAt(mark) * size - orderFees;
      if (!(atMarkUsdc >= FLIP_MIN_AT_MARK_USDC)) continue;

      const read = ctx.fillsFor(leg.instrumentId ?? q.instrumentId);
      const fills = (read ?? []).filter((f) => f.side === rfqSide && f.ts >= ctx.now - FILL_WINDOW_MS);
      // The worst recent fill, not the median: a maker owes nobody the better one.
      const vsMark =
        fills.length > 0
          ? sellBook ? Math.max(...fills.map((f) => f.vsMark)) : Math.min(...fills.map((f) => f.vsMark))
          : spot != null && mark >= spot * ROUGH_MIN_MARK_OF_SPOT
            ? sellBook ? ROUGH_CUSHION : -ROUGH_CUSHION
            : null;
      const base = { row, instrumentId: leg.instrumentId ?? q.instrumentId, direction, atMarkUsdc };
      const estPrice = vsMark != null ? mark * (1 + vsMark) : null;
      const net = estPrice != null && estPrice > 0 ? netAt(estPrice) : null;
      const total = net != null ? net * size - orderFees : null;
      if (estPrice == null || net == null || total == null || !(total > 0)) {
        out.push({ ...base, flip: null });
        continue;
      }
      const otherMarks: number[] = [];
      let hedge: RfqFlip['hedge'] = null;
      for (const v of VENUE_ORDER) {
        const o = v === 'derive' ? null : row.legs[v];
        if (!o?.quote || (o.strikeOffset ?? 0) !== 0 || (o.expiryOffsetDays ?? 0) !== 0) continue;
        if (o.quote.flags?.some((f) => NOT_A_HEDGE.has(f))) continue;
        const kind = VENUE_SPECS[v].quoteKind;
        if (kind === 'amm_synthetic' || kind === 'indicative') continue;
        const m = positive(o.quote.mark);
        if (m != null && o.quote.ts >= ctx.now - ctx.staleQuoteMs) otherMarks.push(m);
        const oe = effectivePrices(row, v, pricing);
        const p = sellBook ? oe.buyEff : oe.sellEff;
        if (p != null && (sellBook ? p < bookEff : p > bookEff) && (hedge == null || (sellBook ? p < hedge.priceEff : p > hedge.priceEff))) {
          hedge = { venue: v, priceEff: round(p) };
        }
      }
      const others = otherMarks.length >= 2 ? median(otherMarks) : null;
      const rfqFee = fee.perContract({ ...feeCtx, legPrice: estPrice, side: rfqSide });
      const perOrders = orderFees / size;
      out.push({
        ...base,
        flip: {
          pairKey: row.pairKey, underlying: row.underlying, expiryDate: row.expiryDate, expiryTs: row.expiryTs, strike: row.strike, kind: row.kind,
          venue: 'derive', direction, bookPrice, size, mark: round(mark),
          othersMark: others != null ? round(others) : null,
          markDisagrees: others != null && (sellBook ? bookEff <= others : bookEff >= others),
          rfqPriceEst: round(estPrice),
          evidence: fills.length > 0 ? 'fills' : 'rough',
          evidenceRead: read !== undefined,
          fills: fills.length,
          lastFillTs: fills.length > 0 ? Math.max(...fills.map((f) => f.ts)) : null,
          priceToBeat: round(sellBook ? bookEff - rfqFee - perOrders : bookEff + rfqFee + perOrders),
          totalNetUsdc: round(total, 2),
          // What the first leg costs: the option bought, held only until the second leg.
          cashUsdc: round((sellBook ? estPrice : bookPrice) * size, 2),
          orderFeesUsdc: orderFees,
          hedge,
        },
      });
    }
  }
  return out;
}

/** Flips that clear at the estimated RFQ price, best total first. */
export function findRfqFlips(rows: Iterable<MatchRow>, ctx: FlipContext): RfqFlip[] {
  return candidates(rows, ctx)
    .flatMap((c) => (c.flip ? [c.flip] : []))
    .sort((a, b) => b.totalNetUsdc - a.totalNetUsdc);
}

const usd = (v: number): string => `$${v.toLocaleString('en-US', { maximumFractionDigits: Math.abs(v) < 100 ? 2 : 0 })}`;

export function formatFlip(f: RfqFlip, now: number): string {
  const sellBook = f.direction === 'sell_book';
  const premium = Math.abs(f.rfqPriceEst / f.mark - 1) * 100;
  const evidence =
    f.evidence === 'fills'
      ? `the worst of ${f.fills} RFQ fill${f.fills === 1 ? '' : 's'} checked on this contract, last ${((now - f.lastFillTs!) / 3_600_000).toFixed(1)} h ago`
      : `a guess (${premium.toFixed(0)}% ${sellBook ? 'over' : 'under'} mark): no recent RFQ fill on this contract`;
  return [
    `🔁 DERIVE FLIP — ${f.pairKey}: about ${usd(f.totalNetUsdc)} after fees`,
    sellBook
      ? `Someone bids ${usd(f.bookPrice)} for ${f.size} (mark ${usd(f.mark)}). Buy by RFQ on Derive below ${usd(f.priceToBeat)}, then sell to that bid.`
      : `Someone offers ${f.size} at ${usd(f.bookPrice)} (mark ${usd(f.mark)}). Buy it, then sell by RFQ on Derive above ${usd(f.priceToBeat)}.`,
    `Estimated RFQ price ${usd(f.rfqPriceEst)}: ${evidence}. Not a quote.`,
    `Needs ${usd(f.cashUsdc)} until the second leg. ${sellBook ? 'The bid can vanish after the first leg' : 'Makers may not answer near that price'}; you would then hold an option you paid for.`,
    ...(f.hedge ? [`Also ${sellBook ? 'cheaper to buy' : 'dearer to sell'} on ${VENUE_SPECS[f.hedge.venue].label} at ${usd(f.hedge.priceEff)} after fees, held to expiry.`] : []),
  ].join('\n');
}

export interface FlipTradeSource {
  instrumentTradeHistory(instrumentId: string): Promise<unknown>;
  optionTradesAt(currency: string, ts: number): Promise<unknown>;
}

export interface FlipWatchOptions {
  source: FlipTradeSource;
  /** Alert at this estimated total, USDC; 0 = never. */
  alertMinUsdc: number;
  notify?: (text: string) => Promise<boolean>;
  now?: () => number;
}

export class FlipWatch {
  private readonly evidence = new Map<string, { at: number; fills: FlipFill[] | null }>();
  private readonly streak = new Map<string, number>();
  private readonly alerted = new Map<string, { at: number; total: number }>();
  private running = false;
  private state: { ts: number | null; flips: RfqFlip[] } = { ts: null, flips: [] };
  lastError: string | null = null;

  constructor(private readonly opts: FlipWatchOptions) {}

  latest(): { ts: number | null; flips: RfqFlip[]; lastError: string | null } {
    return { ...this.state, lastError: this.lastError };
  }

  /** One cycle's rows. Reads fill evidence for the best unread contracts, then lists and alerts. */
  async observe(rows: Iterable<MatchRow>, pricing: Omit<FlipContext, 'now' | 'fillsFor'>): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.opts.now?.() ?? Date.now();
      const ctx: FlipContext = { ...pricing, now, fillsFor: (id) => this.evidence.get(id)?.fills ?? undefined };
      const found = candidates(rows, ctx);
      for (const [id, e] of this.evidence) if (now - e.at > EVIDENCE_TTL_MS && !found.some((c) => c.instrumentId === id)) this.evidence.delete(id);
      // Listed flips first, then contracts never read, then the largest at mark: ~70 contracts can qualify for a read, and
      // at two a cycle a re-read of a big one that never clears would keep a listed flip waiting (live 2026-12-26).
      const rank = (c: Candidate) => (c.flip ? 0 : this.evidence.has(c.instrumentId) ? 2 : 1);
      found.sort((a, b) => rank(a) - rank(b) || (b.flip?.totalNetUsdc ?? 0) - (a.flip?.totalNetUsdc ?? 0) || b.atMarkUsdc - a.atMarkUsdc);
      const byContract = new Map<string, Candidate>();
      for (const c of found) if (!byContract.has(c.instrumentId)) byContract.set(c.instrumentId, c);
      const due = [...byContract.values()].filter((c) => {
        const e = this.evidence.get(c.instrumentId);
        return !e || now - e.at > (e.fills ? EVIDENCE_TTL_MS : EVIDENCE_RETRY_MS);
      });
      for (const c of due.slice(0, MAX_READS_PER_CYCLE)) await this.readFills(c.instrumentId, c.row.underlying, now);
      const flips = findRfqFlips(new Set(found.map((c) => c.row)), ctx);
      this.state = { ts: now, flips };
      await this.alert(flips, now);
    } finally {
      this.running = false;
    }
  }

  /** The contract's recent RFQ fills that were single-leg: a package's leg prices are an allocation, not a market. */
  private async readFills(instrumentId: string, underlying: string, now: number): Promise<void> {
    try {
      // The contract's own history shows only its leg, so each fill is looked up again across the currency at its timestamp.
      const own = parseDeriveRfqPrints(await this.opts.source.instrumentTradeHistory(instrumentId), underlying, () => null);
      const recent = own.filter((p) => p.instrumentId === instrumentId && p.vsMark != null && p.ts >= now - FILL_WINDOW_MS).sort((a, b) => b.ts - a.ts);
      const fills: FlipFill[] = [];
      for (const side of ['buy', 'sell'] as const) {
        for (const p of recent.filter((x) => x.side === side).slice(0, MAX_FILLS_CHECKED)) {
          const at = parseDeriveRfqPrints(await this.opts.source.optionTradesAt(underlying, p.ts), underlying, () => null);
          if (at.find((x) => x.id === p.id)?.legs === 1) fills.push({ ts: p.ts, side, vsMark: p.vsMark! });
        }
      }
      this.evidence.set(instrumentId, { at: now, fills });
      this.lastError = null;
    } catch (err) {
      this.evidence.set(instrumentId, { at: now, fills: null });
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  private async alert(flips: RfqFlip[], now: number): Promise<void> {
    const min = this.opts.alertMinUsdc;
    const good = flips.filter((f) => min > 0 && f.totalNetUsdc >= min && !f.markDisagrees);
    const keys = new Set(good.map((f) => `${f.pairKey}|${f.direction}`));
    for (const k of this.streak.keys()) if (!keys.has(k)) this.streak.delete(k);
    for (const [k, a] of this.alerted) if (now - a.at >= REALERT_MS) this.alerted.delete(k);
    for (const f of good) {
      const k = `${f.pairKey}|${f.direction}`;
      const n = (this.streak.get(k) ?? 0) + 1;
      this.streak.set(k, n);
      // Two cycles running, and only once its fills were looked up: a guess is a last resort, not a missing read.
      if (n < 2 || !f.evidenceRead || !this.opts.notify) continue;
      const last = this.alerted.get(k);
      if (last && f.totalNetUsdc < 2 * last.total) continue;
      if (await this.opts.notify(formatFlip(f, now))) this.alerted.set(k, { at: now, total: f.totalNetUsdc });
    }
  }
}
