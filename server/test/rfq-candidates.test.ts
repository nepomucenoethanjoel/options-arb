import { describe, expect, it } from 'vitest';
import { RFQ_SPECS, type MatchRow, type OptionQuote, type Venue } from '@options-arb/shared';
import { findRfqCandidates, type RfqContext } from '../src/rfqCandidates';
import type { VenueFeeModel } from '../src/signals/fees';

const NOW = Date.UTC(2026, 11, 25, 12);
const EXPIRY = NOW + 7 * 86_400_000;
const flat = (perContract: number, perOrder = 0): VenueFeeModel => ({ perContract: () => perContract, perOrder });
const fees: Partial<Record<Venue, VenueFeeModel>> = { derive: flat(0.1, 0.5), hypercall: flat(0), paradex: flat(0.3), gate: flat(0.05), olive: flat(0) };
const ctx = (o: Partial<RfqContext> = {}): RfqContext => ({
  fees, spots: { NVDA: 140 }, now: NOW, staleQuoteMs: 60_000, capitalBorrowRateApr: 0, capitalBasis: 'collateral', size: 100, ...o,
});
const q = (venue: Venue, o: Partial<OptionQuote>): OptionQuote =>
  ({ venue, instrumentId: `${venue}-x`, ts: NOW - 1_000, bid: null, ask: null, mark: null, bidSize: null, askSize: null, iv: 0.5, indexPrice: 140, source: 'test', ...o }) as OptionQuote;
function row(legs: Partial<Record<Venue, OptionQuote>>, extra: Partial<Record<Venue, { strikeOffset?: number }>> = {}): MatchRow {
  return {
    pairKey: 'NVDA-20270101-135-P', underlying: 'NVDA', expiryTs: EXPIRY, expiryDate: '20270101', strike: 135, kind: 'put', matchType: 'exact_match',
    legs: Object.fromEntries(Object.entries(legs).map(([v, quote]) => [v, { venue: v, instrumentId: quote!.instrumentId, quote, ...extra[v as Venue] }])),
  } as unknown as MatchRow;
}

describe('findRfqCandidates (row 125)', () => {
  it('RFQ buy on Derive against the Hypercall bid: price to beat = screen sell − Derive fee − cushion; at mark nets the rest', () => {
    // Hypercall bid 3.30 (0 fee); Derive mark 3.00, ask 3.60 (its screen does not clear).
    const rows = [row({ hypercall: q('hypercall', { bid: 3.3, bidSize: 150, ask: 3.6, askSize: 150, mark: 3.4 }), derive: q('derive', { bid: 2.8, ask: 3.6, askSize: 50, mark: 3.0 }) })];
    const [c, ...rest] = findRfqCandidates(rows, ctx({ minNetUsdc: 0.05 }));
    expect(rest.filter((x) => x.rfqVenue === 'derive' && x.rfqSide === 'buy')).toEqual([]);
    expect(c).toMatchObject({ rfqVenue: 'derive', rfqSide: 'buy', screenVenue: 'hypercall', screenPrice: 3.3, reason: 'price', tradeSize: 100 });
    expect(c!.priceToBeat).toBeCloseTo(3.3 - 0.1 - 0.05, 6);
    expect(c!.netAtMarkUsdc).toBeCloseTo(3.3 - 3.0 - 0.1, 6);
    expect(c!.totalNetAtMarkUsdc).toBeCloseTo(0.2 * 100 - 0.5, 6); // Derive's per-order fee once
    expect(c!.minContracts).toBeNull(); // Derive states no RFQ minimum (row 124)
    expect(c!.meetsMinimum).toBeNull();
  });

  it('RFQ sell on Hypercall against the Derive ask, with the 0% RFQ taker fee', () => {
    const rows = [row({ hypercall: q('hypercall', { bid: 3.0, bidSize: 10, ask: 3.9, mark: 3.8 }), derive: q('derive', { bid: 3.0, ask: 3.4, askSize: 200, mark: 3.2 }) })];
    const c = findRfqCandidates(rows, ctx()).find((x) => x.rfqVenue === 'hypercall' && x.rfqSide === 'sell')!;
    expect(c.screenVenue).toBe('derive');
    expect(c.priceToBeat).toBeCloseTo(3.4 + 0.1, 6); // Derive's buy after its fee; Hypercall charges RFQ takers nothing
    expect(c.netAtMarkUsdc).toBeCloseTo(3.8 - 3.5, 6);
    expect(c.meetsMinimum).toBeNull(); // Hypercall states no minimum
  });

  it("Paradex RFQ legs pay no fee even though its book model charges one", () => {
    expect(RFQ_SPECS.paradex!.takerFee).toBe('zero');
    const rows = [row({ paradex: q('paradex', { bid: 2.5, ask: 3.5, mark: 3.0 }), gate: q('gate', { bid: 3.2, bidSize: 100, ask: 3.9, askSize: 100 }) })];
    const c = findRfqCandidates(rows, ctx()).find((x) => x.rfqVenue === 'paradex' && x.rfqSide === 'buy')!;
    expect(c.netAtMarkUsdc).toBeCloseTo(3.2 - 0.05 - 3.0, 6);
  });

  it('a route the RFQ venue already fills on screen at the screen size is left to the profit table; a thinner book is a size candidate', () => {
    const legs = (askSize: number) => ({ hypercall: q('hypercall', { bid: 3.5, bidSize: 100, mark: 3.4 }), derive: q('derive', { bid: 2.9, ask: 3.1, askSize, mark: 3.0 }) });
    expect(findRfqCandidates([row(legs(200))], ctx()).filter((x) => x.rfqVenue === 'derive')).toEqual([]);
    const thin = findRfqCandidates([row(legs(20))], ctx()).find((x) => x.rfqVenue === 'derive')!;
    expect(thin).toMatchObject({ reason: 'size', rfqBookSize: 20, screenSize: 100 });
  });

  it('charges the USD/USDT settlement gap on the short leg (row 129)', () => {
    const btc = {
      ...row({
        hypercall: q('hypercall', { bid: 31_500, bidSize: 1, ask: 31_900, mark: 31_800, indexPrice: 50_000 }),
        paradex: q('paradex', { bid: 29_000, ask: 32_500, mark: 31_400, indexPrice: 50_000 }),
      }),
      pairKey: 'BTC-20270101-18600-C', underlying: 'BTC', strike: 18_600, kind: 'call',
    } as MatchRow;
    const find = (usdtUsd: number | null) => findRfqCandidates([btc], ctx({ spots: { BTC: 50_000 }, size: 1, usdtUsd })).find((x) => x.rfqVenue === 'paradex' && x.rfqSide === 'buy')!;
    expect(find(null).netAtMarkUsdc).toBeCloseTo(100, 6);
    // Deep in the money: the whole 7 bps of $50,000 goes, off both the net and the price to beat.
    expect(find(0.9993).netAtMarkUsdc).toBeCloseTo(100 - 35, 1);
    expect(find(0.9993).priceToBeat).toBeCloseTo(find(null).priceToBeat - 35, 1);
  });

  it('no candidate from a stale screen leg, a stale RFQ mark, a mismatched strike, or an AMM screen leg', () => {
    const good = { hypercall: q('hypercall', { bid: 3.3, bidSize: 100, mark: 3.4 }), derive: q('derive', { bid: 2.8, ask: 3.6, mark: 3.0 }) };
    expect(findRfqCandidates([row(good)], ctx()).length).toBeGreaterThan(0);
    expect(findRfqCandidates([row({ ...good, hypercall: { ...good.hypercall, ts: NOW - 120_000 } })], ctx()).filter((x) => x.rfqVenue === 'derive')).toEqual([]);
    expect(findRfqCandidates([row({ ...good, derive: { ...good.derive, ts: NOW - 120_000 } })], ctx()).filter((x) => x.rfqVenue === 'derive')).toEqual([]);
    expect(findRfqCandidates([row(good, { hypercall: { strikeOffset: 5 } })], ctx())).toEqual([]);
    expect(findRfqCandidates([row({ olive: q('olive', { mark: 3.3 }), derive: good.derive })], ctx())).toEqual([]);
  });

  it('a pair that cannot clear its per-order fees at the requested size is not listed; below the venue minimum is marked', () => {
    const rows = [row({ hypercall: q('hypercall', { bid: 3.11, bidSize: 100, mark: 3.4 }), derive: q('derive', { bid: 2.8, ask: 3.6, mark: 3.0 }) })];
    expect(findRfqCandidates(rows, ctx({ size: 2 })).filter((x) => x.rfqVenue === 'derive')).toEqual([]); // 2 × 0.01 < 0.5
    const btc = (size: number) => ({ ...row({ hypercall: q('hypercall', { bid: 3.6, bidSize: 100 }), paradex: q('paradex', { mark: 3.0 }) }), underlying: 'BTC', size });
    const at = (size: number) => findRfqCandidates([btc(size)], ctx({ size, spots: { BTC: 50_000 } })).find((x) => x.rfqVenue === 'paradex')!;
    expect(at(0.0005).meetsMinimum).toBe(false); // Paradex: 0.001 BTC
    expect(at(0.001).meetsMinimum).toBe(true);
  });

  it('the capital drag comes off the net, as in the signal engine; a drag larger than the edge lists nothing', () => {
    const at = (bid: number) => [row({ hypercall: q('hypercall', { bid, bidSize: 100, mark: 3.4 }), derive: q('derive', { bid: 2.8, ask: 3.7, mark: 3.0 }) })];
    expect(findRfqCandidates(at(3.3), ctx({ capitalBorrowRateApr: 0.08 })).filter((x) => x.rfqVenue === 'derive')).toEqual([]); // 0.20 < 0.207
    const rows = at(3.6);
    const c = findRfqCandidates(rows, ctx({ capitalBorrowRateApr: 0.08 })).find((x) => x.rfqVenue === 'derive')!;
    const drag = 135 * 0.08 * (7 / 365); // collateral basis: a put locks K
    expect(c.capitalUsdc).toBe(135);
    expect(c.netAtMarkUsdc).toBeCloseTo(0.5 - drag, 4);
    // 7 days out: inside a 14-day cutoff nothing is charged (row 127), the capital still shows.
    const free = findRfqCandidates(rows, ctx({ capitalBorrowRateApr: 0.08, capitalFreeDays: 14 })).find((x) => x.rfqVenue === 'derive')!;
    expect(free).toMatchObject({ capitalUsdc: 135, netAtMarkUsdc: 0.5 });
  });

  it("Derive states no RFQ minimum: 100 × minimum_amount is its block-trade rule (row 124)", () => {
    expect(['BTC', 'ETH', 'NVDA', 'ANT'].map((u) => RFQ_SPECS.derive!.minContracts(u))).toEqual([null, null, null, null]);
    expect(RFQ_SPECS.deribit!.minContracts('BTC')).toBe(25);
    expect(RFQ_SPECS.okx!.minNotionalUsd).toBe(1_000);
  });
});
