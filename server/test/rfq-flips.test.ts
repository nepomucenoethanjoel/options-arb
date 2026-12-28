import { describe, expect, it } from 'vitest';
import type { MatchRow, OptionQuote, Venue } from '@options-arb/shared';
import { findRfqFlips, FlipWatch, formatFlip, type FlipContext, type FlipFill, type FlipTradeSource } from '../src/rfqFlips';
import { feeModels } from '../src/signals/fees';

const NOW = Date.UTC(2026, 11, 26, 14, 15);
const H = 3_600_000;
const ID = 'BTC-20271231-60000-C';
const fees = feeModels({ deriveTakerFeeBps: 3, oliveFeeNotionalBps: 5, oliveFeePremiumPct: 10, solanaFeeUsdc: 0.05, hypercallFeeBps: 0 });
const q = (venue: Venue, o: Partial<OptionQuote>): OptionQuote =>
  ({ venue, instrumentId: venue === 'derive' ? ID : `${venue}-x`, ts: NOW - 1_000, bid: null, ask: null, mark: null, bidSize: null, askSize: null, iv: 0.57, indexPrice: 49_350, source: 'test', ...o }) as OptionQuote;
function row(legs: Partial<Record<Venue, OptionQuote>>, o: Partial<MatchRow> = {}): MatchRow {
  return {
    pairKey: ID, underlying: 'BTC', expiryTs: Date.UTC(2027, 11, 31, 8), expiryDate: '20271231', strike: 60_000, kind: 'call', matchType: 'exact_match',
    legs: Object.fromEntries(Object.entries(legs).map(([v, quote]) => [v, { venue: v, instrumentId: quote!.instrumentId, quote }])),
    ...o,
  } as unknown as MatchRow;
}
const ctx = (fills?: FlipFill[], o: Partial<FlipContext> = {}): FlipContext => ({ fees, spots: { BTC: 49_350 }, now: NOW, staleQuoteMs: 60_000, minTestedUsdc: 50, fillsFor: () => fills, ...o });
const FEE = 49_350 * 0.0003;
const real = q('derive', { bid: 11_070, bidSize: 0.3, mark: 8_365 });
const okx = q('okx', { bid: 8_044, ask: 8_340, bidSize: 19, askSize: 19, mark: 8_090 });
const deribit = q('deribit', { mark: 8_101 });
/** The contract's six RFQ buys in the 48 h before the bid (public trade history), newest first. */
const realFills: FlipFill[] = [
  { ts: NOW - 25 * H, side: 'buy', size: 0.01789, vsMark: 9_089 / 8_146 - 1 },
  ...[0.01706, 0.01478, 0.01789, 0.01789].map((size) => ({ ts: NOW - 28 * H, side: 'buy' as const, size, vsMark: 9_538 / 8_600 - 1 })),
  { ts: NOW - 28.2 * H, side: 'buy', size: 0.09803, vsMark: 0.105 },
];
const TESTED = 0.18354;

describe('findRfqFlips (row 128)', () => {
  it('the 2026-12-26 bid: buy by RFQ at the worst recent premium over mark, sell to the bid; strong at the size makers filled', () => {
    const [f, ...rest] = findRfqFlips([row({ derive: real, okx, deribit })], ctx(realFills));
    expect(rest).toEqual([]);
    const est = 8_365 * (9_089 / 8_146); // +11.6%, the worst of the six
    expect(f).toMatchObject({ direction: 'sell_book', bookPrice: 11_070, size: 0.3, evidence: 'fills', fills: 6, lastFillTs: NOW - 25 * H, weak: [], exitPrice: null });
    expect(f!.rfqPriceEst).toBeCloseTo(est, 3);
    expect(f!.totalNetUsdc).toBeCloseTo((11_070 - est - 2 * FEE) * 0.3 - 0.2, 1);
    expect(f!.totalNetUsdc).toBeGreaterThan(500);
    expect(f!.cashUsdc).toBeCloseTo(est * 0.3, 1);
    expect(f!.orderFeesUsdc).toBeCloseTo(0.2, 9);
    expect(f!.testedSize).toBeCloseTo(TESTED, 9);
    expect(f!.testedNetUsdc).toBeCloseTo((11_070 - est - 2 * FEE) * TESTED - 0.2, 1);
    expect(f!.testedNetUsdc).toBeGreaterThan(300);
    expect(f!.priceToBeat).toBeCloseTo(11_070 - 2 * FEE - 0.2 / TESTED, 3); // the order fees spread over the tested size
    expect(f!.otherMark).toEqual({ venue: 'deribit', mark: 8_101 }); // the least favourable one
    expect(f!.hedge?.venue).toBe('okx');
  });

  it('a low ask: buy it, sell by RFQ at the worst recent discount', () => {
    const fills: FlipFill[] = [{ ts: NOW - H, side: 'sell', size: 0.4, vsMark: -0.05 }, { ts: NOW - H, side: 'sell', size: 0.4, vsMark: -0.18 }, { ts: NOW - H, side: 'buy', size: 9, vsMark: 0.4 }];
    const [f] = findRfqFlips([row({ derive: q('derive', { bid: 5_000, ask: 6_000, askSize: 0.5, mark: 8_365 }) })], ctx(fills));
    expect(f).toMatchObject({ direction: 'buy_book', evidence: 'fills', fills: 2, testedSize: 0.5, cashUsdc: 3_000, hedge: null, otherMark: null, exitPrice: 5_000, weak: [] });
    expect(f!.rfqPriceEst).toBeCloseTo(8_365 * 0.82, 3);
    expect(f!.totalNetUsdc).toBeCloseTo((8_365 * 0.82 - 6_000 - 2 * FEE) * 0.5 - 0.2, 1);
    expect(f!.priceToBeat).toBeCloseTo(6_000 + 2 * FEE + 0.4, 3);
  });

  it('without a fill in 48 h it guesses 25% against the requester, but not on a near-zero mark', () => {
    const old: FlipFill[] = [{ ts: NOW - 49 * H, side: 'buy', size: 1, vsMark: 0.01 }];
    const [f] = findRfqFlips([row({ derive: real })], ctx(old));
    expect(f).toMatchObject({ evidence: 'rough', evidenceRead: true, fills: 0, lastFillTs: null, testedSize: 0, testedNetUsdc: null, weak: ['few_fills', 'small_size'] });
    expect(f!.rfqPriceEst).toBeCloseTo(8_365 * 1.25, 3);
    expect(findRfqFlips([row({ derive: real })], ctx(undefined))[0]!.evidenceRead).toBe(false);
    // mark 40 < 0.1% of 49,350
    const cheap = row({ derive: q('derive', { bid: 100, bidSize: 10, mark: 40 }) });
    expect(findRfqFlips([cheap], ctx([]))).toEqual([]);
    expect(findRfqFlips([cheap], ctx([{ ts: NOW - H, side: 'buy', size: 1, vsMark: 0.1 }]))).toHaveLength(1);
  });

  it('an order the estimate does not clear, one worth little at mark, a stale quote or a mismatched strike is not listed', () => {
    expect(findRfqFlips([row({ derive: { ...real, bid: 9_200 } })], ctx(realFills))).toEqual([]);
    expect(findRfqFlips([row({ derive: { ...real, bidSize: 0.005 } })], ctx(realFills))).toEqual([]);
    expect(findRfqFlips([row({ derive: { ...real, ts: NOW - 120_000 } })], ctx(realFills))).toEqual([]);
    const off = row({ derive: real });
    off.legs.derive!.strikeOffset = 1_000;
    expect(findRfqFlips([off], ctx(realFills))).toEqual([]);
  });

  // The alert the owner tested on 2026-12-26: estimated $49.31, quoted $21.00.
  const zec = (strike: number, ask: number, mark: number, o: { bid?: number; paradex?: number } = {}) =>
    row(
      { derive: q('derive', { instrumentId: `ZEC-20270326-${strike}-C`, bid: o.bid ?? null, bidSize: 10, ask, askSize: 10, mark }), ...(o.paradex ? { paradex: q('paradex', { mark: o.paradex }) } : {}) },
      { pairKey: `ZEC-20270326-${strike}-C`, underlying: 'ZEC', expiryDate: '20270326', expiryTs: Date.UTC(2027, 2, 26, 8), strike },
    );
  const zecChain = [
    zec(1_600, 67.5, 77.0), zec(1_800, 53.6, 62.4), zec(1_900, 48.3, 56.7),
    zec(2_000, 43.7, 51.8, { bid: 19.8, paradex: 32.79 }), zec(2_200, 36.5, 43.8), zec(2_400, 31.0, 37.8, { paradex: 21.4 }),
  ];
  const sell = (size: number, vsMark: number): FlipFill => ({ ts: NOW - 30 * H, side: 'sell', size, vsMark });

  it('the ZEC calls that alerted wrongly are listed as weak, with every reason', () => {
    const fills: Record<string, FlipFill[]> = { 'ZEC-20270326-2000-C': [sell(1, 52.46 / 54.895 - 1)], 'ZEC-20270326-2400-C': [sell(1.4, 0.115), sell(1.4, -0.046)] };
    const flips = findRfqFlips(zecChain, ctx(undefined, { spots: { ZEC: 804 }, fillsFor: (id) => fills[id] ?? [] }));
    const at = (strike: number) => flips.find((f) => f.strike === strike)!;
    expect(at(2_000)).toMatchObject({
      fills: 1, testedSize: 1, otherMark: { venue: 'paradex', mark: 32.79 }, neighbours: { past: 5, quoted: 5 }, exitPrice: 19.8,
      weak: ['few_fills', 'other_mark', 'neighbours', 'small_size'],
    });
    expect(at(2_000).totalNetUsdc).toBeGreaterThan(50); // what the old rule alerted on
    expect(at(2_000).testedNetUsdc).toBeLessThan(6);
    // Two fills are not enough on their own.
    expect(at(2_400)).toMatchObject({ fills: 2, testedSize: 2.8, weak: ['other_mark', 'neighbours', 'small_size'] });
  });

  it('each rule marks a flip weak on its own', () => {
    const weak = (rows: MatchRow[], fills = realFills, o: Partial<FlipContext> = {}) => findRfqFlips(rows, ctx(fills, o)).find((f) => f.pairKey === ID)!.weak;
    const base = row({ derive: real, okx, deribit });
    expect(weak([base])).toEqual([]);
    expect(weak([base], [{ ...realFills[0]!, size: 0.3 }])).toEqual(['few_fills']);
    expect(weak([row({ derive: real, okx, deribit: q('deribit', { mark: 11_200 }) })])).toEqual(['other_mark']); // one venue is enough
    expect(weak([base], realFills, { minTestedUsdc: 1_000 })).toEqual(['small_size']);
    const near = (strike: number, bid: number, o: Partial<MatchRow> = {}) => row({ derive: q('derive', { bid, bidSize: 1, mark: 5_000 }) }, { pairKey: `N-${strike}`, strike, ...o });
    expect(weak([base, near(65_000, 6_000), near(70_000, 3_000), near(55_000, 6_000)])).toEqual(['neighbours']);
    expect(weak([base, near(65_000, 6_000), near(70_000, 3_000)])).toEqual([]); // half is not most
    // Far strikes, puts and other expiries are not neighbours.
    expect(weak([base, near(90_000, 6_000), near(65_000, 6_000, { kind: 'put' }), near(65_000, 6_000, { expiryTs: 1 + Date.UTC(2027, 11, 31, 8) })])).toEqual([]);
  });

  it('the tested size adds up the fills and never exceeds the order; strong flips come first', () => {
    const many = [1, 2, 3].map(() => ({ ...realFills[0]!, size: 0.2 }));
    expect(findRfqFlips([row({ derive: real })], ctx(many))[0]).toMatchObject({ testedSize: 0.3, weak: [] });
    const bigWeak = row({ derive: { ...real, instrumentId: 'BIG', bidSize: 5 }, okx: q('okx', { mark: 12_000 }) }, { pairKey: 'BIG' });
    expect(findRfqFlips([bigWeak, row({ derive: real })], ctx(many)).map((f) => f.pairKey)).toEqual([ID, 'BIG']);
  });
});

/** Raw taker rows as Derive answers them, wallets included. */
const trade = (id: string, rfq: string, ts: number, price: number, mark: number, o: Record<string, unknown> = {}) => ({
  trade_id: id, instrument_name: ID, timestamp: ts, trade_price: String(price), trade_amount: '0.01', mark_price: String(mark), index_price: '49350', direction: 'buy',
  quote_id: 'q', rfq_id: rfq, wallet: 'WALLET-SCRUBBED', subaccount_id: 1, tx_hash: 'TX-SCRUBBED', liquidity_role: 'taker', ...o,
});

function source(trades: ReturnType<typeof trade>[]): FlipTradeSource & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    instrumentTradeHistory: async (id) => (calls.push(id), { trades: trades.filter((t) => t.instrument_name === id) }),
    optionTradesAt: async (cur, ts) => (calls.push(`${cur}@${ts}`), { trades: trades.filter((t) => t.timestamp === ts) }),
  };
}
const pricing = { fees, spots: { BTC: 49_350 }, staleQuoteMs: 60_000 };

describe('FlipWatch', () => {
  const single = trade('1', 'a', NOW - 25 * H, 9_089, 8_146);
  const solid = [trade('1', 'a', NOW - 25 * H, 9_089, 8_146, { trade_amount: '0.5' }), trade('4', 'd', NOW - 26 * H, 9_050, 8_146, { trade_amount: '0.5' })];
  const pkg = [trade('2', 'b', NOW - H, 20_000, 8_146), trade('3', 'b', NOW - H, 5, 5, { instrument_name: 'BTC-20271231-70000-C' })];

  it('leaves out a fill that was one leg of a package, seen by reading its timestamp across the currency', async () => {
    const src = source([single, ...pkg]);
    const w = new FlipWatch({ source: src, alertMinUsdc: 50, now: () => NOW });
    await w.observe([row({ derive: real })], pricing);
    expect(src.calls).toEqual([ID, `BTC@${NOW - H}`, `BTC@${NOW - 25 * H}`]);
    const { flips } = w.latest();
    expect(flips[0]).toMatchObject({ evidence: 'fills', fills: 1, testedSize: 0.01, lastFillTs: NOW - 25 * H });
    expect(JSON.stringify(flips)).not.toMatch(/SCRUBBED|wallet|subaccount|tx_hash|rfq_id/);
  });

  it('alerts on the second cycle running, again only after an hour or at double the total; a gap in between starts over', async () => {
    let now = NOW;
    const sent: string[] = [];
    const w = new FlipWatch({ source: source(solid), alertMinUsdc: 50, now: () => now, notify: async (t) => (sent.push(t), true) });
    const cycle = async (derive: OptionQuote | null, dt = 15_000) => {
      now += dt;
      await w.observe(derive ? [row({ derive: { ...derive, ts: now } })] : [], pricing);
      return sent.length;
    };
    expect(await cycle(real)).toBe(0);
    expect(await cycle(null)).toBe(0);
    expect(await cycle(real)).toBe(0);
    expect(await cycle(real)).toBe(1);
    expect(sent[0]).toMatch(/DERIVE FLIP/);
    expect(await cycle(real)).toBe(1);
    expect(await cycle({ ...real, bidSize: 0.7 })).toBe(2); // more than double
    expect(await cycle(real, 61 * 60_000)).toBe(3);
  });

  it('stays silent on one disagreeing mark, one fill, below the minimum, when off, and while the fills could not be read', async () => {
    const run = async (o: { legs?: Partial<Record<Venue, OptionQuote>>; min?: number; src?: FlipTradeSource }) => {
      const sent: string[] = [];
      const w = new FlipWatch({ source: o.src ?? source(solid), alertMinUsdc: o.min ?? 50, now: () => NOW, notify: async (t) => (sent.push(t), true) });
      for (let i = 0; i < 3; i++) await w.observe([row({ derive: real, ...o.legs })], pricing);
      return { sent: sent.length, latest: w.latest() };
    };
    expect((await run({})).sent).toBe(1);
    expect((await run({ legs: { okx: q('okx', { mark: 11_100 }) } })).sent).toBe(0);
    expect((await run({ src: source([solid[0]!]) })).sent).toBe(0); // one fill
    expect((await run({ min: 5_000 })).sent).toBe(0);
    expect((await run({ min: 0 })).sent).toBe(0);
    const failed = await run({ src: { instrumentTradeHistory: async () => { throw new Error('HTTP 521'); }, optionTradesAt: async () => ({}) } });
    expect(failed.sent).toBe(0);
    expect(failed.latest).toMatchObject({ lastError: 'HTTP 521' });
    expect(failed.latest.flips[0]).toMatchObject({ evidence: 'rough', evidenceRead: false });
  });

  it('looks up at most six fills, only on the side the flip needs', async () => {
    const buys = Array.from({ length: 9 }, (_, i) => trade(`b${i}`, `rb${i}`, NOW - (i + 1) * H, 9_000, 8_146));
    const sells = Array.from({ length: 9 }, (_, i) => trade(`s${i}`, `rs${i}`, NOW - (i + 1) * H - 1, 8_000, 8_146, { direction: 'sell' }));
    const src = source([...buys, ...sells]);
    const w = new FlipWatch({ source: src, alertMinUsdc: 50, now: () => NOW });
    await w.observe([row({ derive: real })], pricing);
    expect(src.calls).toEqual([ID, ...[1, 2, 3, 4, 5, 6].map((h) => `BTC@${NOW - h * H}`)]);
    expect(w.latest().flips[0]!.fills).toBe(6);
  });

  it('weighs neighbours that hold no flip of their own', async () => {
    const sent: string[] = [];
    const w = new FlipWatch({ source: source(solid), alertMinUsdc: 50, now: () => NOW, notify: async (t) => (sent.push(t), true) });
    const near = row({ derive: q('derive', { instrumentId: 'N', bid: 5_001, bidSize: 0.01, mark: 5_000 }) }, { pairKey: 'N', strike: 65_000 });
    for (let i = 0; i < 3; i++) await w.observe([row({ derive: real }), near].values(), pricing);
    expect(w.latest().flips[0]!.weak).toEqual(['neighbours']);
    expect(sent).toEqual([]);
  });

  it('reads two contracts a cycle, the largest first, and each once per 10 minutes', async () => {
    let now = NOW;
    const src = source([]);
    const w = new FlipWatch({ source: src, alertMinUsdc: 50, now: () => now });
    const rows = () => [1, 3, 2].map((n) => row({ derive: { ...real, ts: now, instrumentId: `BTC-${n}`, bidSize: n / 10 } }, { pairKey: `BTC-${n}` }));
    await w.observe(rows(), pricing);
    expect(src.calls).toEqual(['BTC-3', 'BTC-2']);
    await w.observe(rows(), pricing);
    await w.observe(rows(), pricing);
    expect(src.calls).toEqual(['BTC-3', 'BTC-2', 'BTC-1']);
    now += 11 * 60_000;
    await w.observe(rows(), pricing);
    expect(src.calls).toHaveLength(5);
  });

  it('reads a listed flip before larger orders the estimate does not clear, and those before any re-read', async () => {
    let now = NOW;
    const src = source([]);
    const w = new FlipWatch({ source: src, alertMinUsdc: 50, now: () => now });
    // Mark + 10% on a big size: worth more at mark than the listed flip, but under the 25% guess.
    const big = (n: number) => row({ derive: { ...real, ts: now, instrumentId: `BIG-${n}`, bid: 9_200, bidSize: 10 - n } }, { pairKey: `BIG-${n}` });
    const rows = () => [big(1), big(2), big(3), big(4), row({ derive: { ...real, ts: now } })];
    await w.observe(rows(), pricing);
    expect(src.calls).toEqual([ID, 'BIG-1']);
    now += 11 * 60_000; // both reads have expired
    await w.observe(rows(), pricing);
    expect(src.calls.slice(2)).toEqual([ID, 'BIG-2']);
    await w.observe(rows(), pricing);
    expect(src.calls.slice(4)).toEqual(['BIG-3', 'BIG-4']);
    await w.observe(rows(), pricing);
    expect(src.calls.slice(6)).toEqual(['BIG-1']);
  });

  it('the notice names the order, the price to beat, the evidence and the risk', () => {
    const [f] = findRfqFlips([row({ derive: real, okx, deribit })], ctx(realFills));
    const text = formatFlip(f!, NOW);
    expect(text).toMatch(/BTC-20271231-60000-C: about \$3\d\d after fees on 0\.18354, the size makers filled in 48 h/);
    expect(text).toContain('Someone bids $11,070 for 0.3 (mark $8,365)');
    expect(text).toMatch(/Get the RFQ quote first: buy 0\.18354 by RFQ only below \$11,03\d/);
    expect(text).toContain('worst of 6 RFQ fills checked on this contract, last 25.0 h ago');
    expect(text).toContain('Not a quote');
    expect(text).toContain('you would then hold an option you paid for');
    expect(text).toContain('OKX');
  });

  it('on a low offer the notice asks for the quote first and prices being stuck', () => {
    const fills = [1, 2].map((h): FlipFill => ({ ts: NOW - h * H, side: 'sell', size: 5, vsMark: -0.04 }));
    const [f] = findRfqFlips([row({ derive: q('derive', { bid: 19.8, bidSize: 10, ask: 43.7, askSize: 10, mark: 51.8 }) })], ctx(fills, { spots: { BTC: 804 } }));
    const text = formatFlip(f!, NOW);
    expect(text).toMatch(/Get the RFQ quote first: buy the offer only if a maker pays more than \$44\.\d+ for 10\./);
    expect(text).toContain("Derive's best bid is $19.8: selling back there loses about $239.");
  });
});
