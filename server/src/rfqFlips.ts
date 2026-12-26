import { VENUE_ORDER, VENUE_SPECS, type FlipWeakness, type MatchRow, type RfqFlip, type Venue } from '@options-arb/shared';
import { parseDeriveRfqPrints } from './rfqPrints';
import { effectivePrices } from './signals/bestVenue';
import type { VenueFeeModel } from './signals/fees';

/**
 * Flips on Derive (row 128): a book order far enough off its mark that the other side could be done by RFQ on the
 * same venue, so the position opens and closes at once — sell into a high bid after buying by RFQ, or buy a low ask
 * and sell it by RFQ. Derive only: no other venue publishes RFQ fills against a mark, and a venue's own mark alone
 * misleads (Hypercall marked a BTC call at $2,237 with every book near $1,400, 2026-12-26). The RFQ price is an
 * estimate, never a quote; the app sends nothing, and no flip reaches a total, an episode or a lasting run.
 *
 * Derive's own mark is often what is off, so a flip is alerted only when nothing contradicts it (`weak` is empty): the
 * owner asked for a quote on an alerted ZEC call estimated at $49.31 and was offered $21.00 (2026-12-26).
 */

/** The book must beat the mark by this much in total, after both fees, before a contract is looked at. */
export const FLIP_MIN_AT_MARK_USDC = 25;
/** RFQ price assumed with no recent fill: this fraction of mark against the requester. */
export const ROUGH_CUSHION = 0.25;
/** No rough estimate under this fraction of spot: a percentage of a near-zero mark says nothing. */
export const ROUGH_MIN_MARK_OF_SPOT = 0.001;
export const FILL_WINDOW_MS = 48 * 3_600_000;
export const MIN_FILLS = 2;
/** Strikes within this |ln| of the contract's are its neighbours (about 25%). */
const NEIGHBOUR_LN = 0.25;
const EVIDENCE_TTL_MS = 10 * 60_000;
const EVIDENCE_RETRY_MS = 60_000;
/** Contracts whose fills are read per cycle, and fills checked for other legs (one request each). */
const MAX_READS_PER_CYCLE = 2;
const MAX_FILLS_CHECKED = 6;
const REALERT_MS = 60 * 60_000;
const NOT_A_HEDGE = new Set(['reference_venue', 'indicative_quote', 'wrapper_basis']);

const positive = (v: number | null | undefined): number | null => (v != null && Number.isFinite(v) && v > 0 ? v : null);

/** A single-leg public RFQ fill of the contract: the requester's side, size and premium over the mark then. */
export interface FlipFill {
  ts: number;
  side: 'buy' | 'sell';
  size: number;
  vsMark: number;
}

export interface FlipContext {
  fees: Partial<Record<Venue, VenueFeeModel>>;
  spots: Record<string, number | null>;
  now: number;
  staleQuoteMs: number;
  /** Recent single-leg RFQ fills by Derive instrument and requester's side; undefined = not read yet. */
  fillsFor: (instrumentId: string, side: FlipFill['side']) => FlipFill[] | undefined;
  /** Net at the tested size a flip must reach to be strong. */
  minTestedUsdc: number;
}

interface Candidate {
  row: MatchRow;
  instrumentId: string;
  rfqSide: FlipFill['side'];
  direction: RfqFlip['direction'];
  atMarkUsdc: number;
  flip: RfqFlip | null;
}

/** Derive's quoted strikes by expiry and type. */
type Chains = Map<string, MatchRow[]>;
const chainKey = (r: MatchRow): string => `${r.underlying}|${r.expiryTs}|${r.kind}`;

function deriveChains(rows: readonly MatchRow[]): Chains {
  const chains: Chains = new Map();
  for (const r of rows) {
    const q = r.legs.derive?.quote;
    if (!positive(q?.mark) || !(positive(q?.bid) || positive(q?.ask))) continue;
    const k = chainKey(r);
    const list = chains.get(k);
    if (list) list.push(r);
    else chains.set(k, [r]);
  }
  return chains;
}

/** Orders on the flip's side at nearby strikes, and how many are past their own mark: most of them means the mark is off. */
function neighboursOf(row: MatchRow, sellBook: boolean, chains: Chains): RfqFlip['neighbours'] {
  let past = 0;
  let quoted = 0;
  for (const r of chains.get(chainKey(row)) ?? []) {
    if (r.strike === row.strike || Math.abs(Math.log(r.strike / row.strike)) > NEIGHBOUR_LN) continue;
    const q = r.legs.derive!.quote!;
    const p = positive(sellBook ? q.bid : q.ask);
    if (p == null) continue;
    quoted++;
    if (sellBook ? p > q.mark! : p < q.mark!) past++;
  }
  return { past, quoted };
}

function round(v: number, dp = 4): number {
  const k = 10 ** dp;
  return Math.round(v * k) / k;
}

/** Every Derive book order beating its mark by FLIP_MIN_AT_MARK_USDC; `flip` is null where the RFQ estimate does not clear. */
function candidates(rows: Iterable<MatchRow>, chains: Chains, ctx: FlipContext): Candidate[] {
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

      const read = ctx.fillsFor(leg.instrumentId ?? q.instrumentId, rfqSide);
      const fills = (read ?? []).filter((f) => f.side === rfqSide && f.ts >= ctx.now - FILL_WINDOW_MS);
      // The worst recent fill, not the median: a maker owes nobody the better one.
      const vsMark =
        fills.length > 0
          ? sellBook ? Math.max(...fills.map((f) => f.vsMark)) : Math.min(...fills.map((f) => f.vsMark))
          : spot != null && mark >= spot * ROUGH_MIN_MARK_OF_SPOT
            ? sellBook ? ROUGH_CUSHION : -ROUGH_CUSHION
            : null;
      const base = { row, instrumentId: leg.instrumentId ?? q.instrumentId, rfqSide, direction, atMarkUsdc } as const;
      const estPrice = vsMark != null ? mark * (1 + vsMark) : null;
      const net = estPrice != null && estPrice > 0 ? netAt(estPrice) : null;
      const total = net != null ? net * size - orderFees : null;
      if (estPrice == null || net == null || total == null || !(total > 0)) {
        out.push({ ...base, flip: null });
        continue;
      }
      let otherMark: RfqFlip['otherMark'] = null;
      let hedge: RfqFlip['hedge'] = null;
      for (const v of VENUE_ORDER) {
        const o = v === 'derive' ? null : row.legs[v];
        if (!o?.quote || (o.strikeOffset ?? 0) !== 0 || (o.expiryOffsetDays ?? 0) !== 0) continue;
        if (o.quote.flags?.some((f) => NOT_A_HEDGE.has(f))) continue;
        const kind = VENUE_SPECS[v].quoteKind;
        if (kind === 'amm_synthetic' || kind === 'indicative') continue;
        const m = positive(o.quote.mark);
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
      const weak: FlipWeakness[] = [];
      if (fills.length < MIN_FILLS) weak.push('few_fills');
      if (otherMark != null && (sellBook ? bookEff <= otherMark.mark : bookEff >= otherMark.mark)) weak.push('other_mark');
      if (neighbours.past * 2 > neighbours.quoted) weak.push('neighbours');
      if (testedNetUsdc == null || testedNetUsdc < ctx.minTestedUsdc) weak.push('small_size');
      const rfqFee = fee.perContract({ ...feeCtx, legPrice: estPrice, side: rfqSide });
      const perOrders = orderFees / (testedSize > 0 ? testedSize : size);
      out.push({
        ...base,
        flip: {
          pairKey: row.pairKey, underlying: row.underlying, expiryDate: row.expiryDate, expiryTs: row.expiryTs, strike: row.strike, kind: row.kind,
          venue: 'derive', direction, bookPrice, size, mark: round(mark),
          otherMark,
          neighbours,
          weak,
          rfqPriceEst: round(estPrice),
          evidence: fills.length > 0 ? 'fills' : 'rough',
          evidenceRead: read !== undefined,
          fills: fills.length,
          lastFillTs: fills.length > 0 ? Math.max(...fills.map((f) => f.ts)) : null,
          priceToBeat: round(sellBook ? bookEff - rfqFee - perOrders : bookEff + rfqFee + perOrders),
          totalNetUsdc: round(total, 2),
          testedSize,
          testedNetUsdc,
          exitPrice: sellBook ? null : positive(q.bid),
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

const listed = (found: Candidate[]): RfqFlip[] =>
  found
    .flatMap((c) => (c.flip ? [c.flip] : []))
    .sort((a, b) => Math.sign(a.weak.length) - Math.sign(b.weak.length) || (b.testedNetUsdc ?? -Infinity) - (a.testedNetUsdc ?? -Infinity) || b.totalNetUsdc - a.totalNetUsdc);

/** Flips that clear at the estimated RFQ price: strong ones first, then the best net at the size makers filled. */
export function findRfqFlips(rows: readonly MatchRow[], ctx: FlipContext): RfqFlip[] {
  return listed(candidates(rows, deriveChains(rows), ctx));
}

const usd = (v: number): string => `$${v.toLocaleString('en-US', { maximumFractionDigits: Math.abs(v) < 100 ? 2 : 0 })}`;

export function formatFlip(f: RfqFlip, now: number): string {
  const sellBook = f.direction === 'sell_book';
  const premium = Math.abs(f.rfqPriceEst / f.mark - 1) * 100;
  const evidence =
    f.evidence === 'fills'
      ? `the worst of ${f.fills} RFQ fill${f.fills === 1 ? '' : 's'} checked on this contract, last ${((now - f.lastFillTs!) / 3_600_000).toFixed(1)} h ago`
      : `a guess (${premium.toFixed(0)}% ${sellBook ? 'over' : 'under'} mark): no recent RFQ fill on this contract`;
  const size = f.testedSize > 0 ? f.testedSize : f.size;
  const net = f.testedNetUsdc ?? f.totalNetUsdc;
  const quoteFirst = sellBook
    ? `Get the RFQ quote first: buy ${size} by RFQ only below ${usd(f.priceToBeat)}, then sell to that bid.`
    : `Get the RFQ quote first: buy the offer only if a maker pays more than ${usd(f.priceToBeat)} for ${size}.`;
  // Giving the option back to Derive's own bid; its two orders' fees are left out, so the loss is at least this.
  const stuck = sellBook
    ? 'The bid can vanish after the first leg; you would then hold an option you paid for.'
    : f.exitPrice != null
      ? `If the maker is gone by then, Derive's best bid is ${usd(f.exitPrice)}: selling back there loses about ${usd((f.bookPrice - f.exitPrice) * size)}.`
      : 'If the maker is gone by then, Derive has no bid to sell back to; you would hold an option you paid for.';
  return [
    `🔁 DERIVE FLIP — ${f.pairKey}: about ${usd(net)} after fees on ${size}, the size makers filled in 48 h`,
    `${sellBook ? 'Someone bids' : 'Someone offers at'} ${usd(f.bookPrice)} for ${f.size} (mark ${usd(f.mark)}).`,
    quoteFirst,
    `Estimated RFQ price ${usd(f.rfqPriceEst)}: ${evidence}. Not a quote.`,
    `Needs ${usd((f.cashUsdc / f.size) * size)} until the second leg. ${stuck}`,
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
  /** By contract and side. */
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
  async observe(rows: Iterable<MatchRow>, pricing: Omit<FlipContext, 'now' | 'fillsFor' | 'minTestedUsdc'>): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.opts.now?.() ?? Date.now();
      const ctx: FlipContext = { ...pricing, now, minTestedUsdc: this.opts.alertMinUsdc, fillsFor: (id, side) => this.evidence.get(`${id}|${side}`)?.fills ?? undefined };
      const key = (c: Candidate) => `${c.instrumentId}|${c.rfqSide}`;
      const all = [...rows];
      const chains = deriveChains(all);
      const found = candidates(all, chains, ctx);
      for (const [k, e] of this.evidence) if (now - e.at > EVIDENCE_TTL_MS && !found.some((c) => key(c) === k)) this.evidence.delete(k);
      // Listed flips first, then contracts never read, then the largest at mark: ~70 contracts can qualify for a read, and
      // at two a cycle a re-read of a big one that never clears would keep a listed flip waiting (live 2026-12-26).
      const rank = (c: Candidate) => (c.flip ? 0 : this.evidence.has(key(c)) ? 2 : 1);
      found.sort((a, b) => rank(a) - rank(b) || (b.flip?.totalNetUsdc ?? 0) - (a.flip?.totalNetUsdc ?? 0) || b.atMarkUsdc - a.atMarkUsdc);
      const byContract = new Map<string, Candidate>();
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
  private async readFills(instrumentId: string, side: FlipFill['side'], underlying: string, now: number): Promise<void> {
    const key = `${instrumentId}|${side}`;
    try {
      // The contract's own history shows only its leg, so each fill is looked up again across the currency at its timestamp.
      const own = parseDeriveRfqPrints(await this.opts.source.instrumentTradeHistory(instrumentId), underlying, () => null);
      const recent = own.filter((p) => p.instrumentId === instrumentId && p.side === side && p.vsMark != null && p.ts >= now - FILL_WINDOW_MS).sort((a, b) => b.ts - a.ts);
      const fills: FlipFill[] = [];
      for (const p of recent.slice(0, MAX_FILLS_CHECKED)) {
        const at = parseDeriveRfqPrints(await this.opts.source.optionTradesAt(underlying, p.ts), underlying, () => null);
        if (at.find((x) => x.id === p.id)?.legs === 1) fills.push({ ts: p.ts, side, size: positive(p.size) ?? 0, vsMark: p.vsMark! });
      }
      this.evidence.set(key, { at: now, fills });
      this.lastError = null;
    } catch (err) {
      this.evidence.set(key, { at: now, fills: null });
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  private async alert(flips: RfqFlip[], now: number): Promise<void> {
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
      const total = f.testedNetUsdc!;
      if (last && total < 2 * last.total) continue;
      if (await this.opts.notify(formatFlip(f, now))) this.alerted.set(k, { at: now, total });
    }
  }
}
