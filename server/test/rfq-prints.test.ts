import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDeriveRfqPrints, parseOkxRfqPrints, RfqPrints, summarizeRfqPrints } from '../src/rfqPrints';

const fixture = (f: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', f), 'utf8'));
const deriveRaw = fixture('derive-trade-history-btc.json');
const okxRaw = fixture('okx-rfq-public-trades.json');

describe('Derive public RFQ fills (row 126)', () => {
  const prints = parseDeriveRfqPrints(deriveRaw, 'BTC', (id) => (id === 'BTC-20261229-46000-P' ? 'BTC-20261229T08-46000-P' : null));

  it('keeps one taker row per RFQ fill, skipping maker rows and book trades', () => {
    expect(prints.map((p) => `${p.instrumentId} ${p.side}`)).toEqual(['BTC-20261229-46000-P buy', 'BTC-20261229-45000-P sell', 'BTC-20270101-52000-C sell']);
  });

  it('prices against the mark at the fill and counts the legs filled together', () => {
    const p = prints[0];
    expect(p.price).toBeCloseTo(164.043, 3);
    expect(p.mark).toBeCloseTo(150.172, 3);
    expect(p.vsMark).toBeCloseTo((164.043008170724 - 150.17230371996) / 150.17230371996, 9);
    expect(p.size).toBe(5.5);
    expect(p.legs).toBe(2);
    expect(prints[2].legs).toBe(1);
    expect(p.pairKey).toBe('BTC-20261229T08-46000-P');
    expect(prints[1].pairKey).toBeNull();
  });

  it('never carries wallet, subaccount or transaction fields', () => {
    const text = JSON.stringify(prints);
    expect(text).not.toMatch(/WALLET-SCRUBBED|TX-SCRUBBED|subaccount|wallet|tx_hash|rfq_id|quote_id/);
    for (const p of prints) expect(Object.keys(p).sort()).toEqual(['id', 'instrumentId', 'legs', 'mark', 'pairKey', 'price', 'side', 'size', 'ts', 'underlying', 'venue', 'vsMark']);
  });

  it('answers nothing for a malformed response', () => {
    expect(parseDeriveRfqPrints({}, 'BTC', () => null)).toEqual([]);
    expect(parseDeriveRfqPrints(null, 'BTC', () => null)).toEqual([]);
  });
});

describe('OKX public block trades (row 126)', () => {
  const coin = (id: string) => (id.startsWith('BTC-USD-') ? 0.01 : null);
  const prints = parseOkxRfqPrints(okxRaw, { BTC: 50_000, ETH: 1_600 }, coin, () => null);

  it('reads option legs of the families the app tracks only', () => {
    expect(prints.some((p) => p.instrumentId.startsWith('PEPE') || p.instrumentId.includes('_UM'))).toBe(false);
    expect(prints.filter((p) => p.underlying === 'BTC')).toHaveLength(4);
    expect(prints.filter((p) => p.underlying === 'ETH')).toHaveLength(1);
  });

  it('converts inverse coin prices with spot and contracts with the listing size', () => {
    const p = prints.find((x) => x.instrumentId === 'BTC-USD-261227-49000-P')!;
    expect(p.price).toBeCloseTo(0.007 * 50_000, 6);
    expect(p.size).toBeCloseTo(100 * 0.01, 9);
    expect(p.side).toBe('sell');
    expect(p.legs).toBe(4);
    expect(p.strategy).toBe('IRON_CONDOR');
    expect(p.mark).toBeNull();
    const eth = prints.find((x) => x.underlying === 'ETH')!;
    expect(eth.price).toBeCloseTo(0.0225 * 1_600, 6);
    expect(eth.size).toBeNull();
  });

  it('skips an inverse leg when spot is unknown', () => {
    expect(parseOkxRfqPrints(okxRaw, {}, coin, () => null)).toEqual([]);
  });
});

describe('summarizeRfqPrints', () => {
  it('reports medians of requester buys and sells against mark', () => {
    const base = { venue: 'derive' as const, underlying: 'BTC', instrumentId: 'x', pairKey: null, price: 1, size: 1, mark: 1, legs: 1 };
    const s = summarizeRfqPrints([
      { ...base, ts: 1, side: 'buy', vsMark: 0.02 },
      { ...base, ts: 2, side: 'buy', vsMark: 0.04 },
      { ...base, ts: 3, side: 'buy', vsMark: 0.1 },
      { ...base, ts: 4, side: 'sell', vsMark: -0.03 },
      { ...base, ts: 5, side: 'sell', vsMark: -0.01 },
      { ...base, venue: 'okx', ts: 6, side: 'sell', mark: null, vsMark: null },
    ]);
    const d = s.find((x) => x.venue === 'derive')!;
    expect(d).toMatchObject({ count: 5, buys: 3, sells: 2, medianBuyVsMark: 0.04, lastTs: 5 });
    expect(d.medianSellVsMark).toBeCloseTo(-0.02, 12);
    expect(s.find((x) => x.venue === 'okx')).toMatchObject({ count: 1, medianBuyVsMark: null, medianSellVsMark: null });
  });
});

describe('RfqPrints store', () => {
  const now = 1798220200000;
  const make = (over: Partial<ConstructorParameters<typeof RfqPrints>[0]> = {}) => {
    const calls: string[] = [];
    let t = now;
    const store = new RfqPrints({
      derive: { publicTradeHistory: async (u: string) => (calls.push(`derive:${u}`), deriveRaw) },
      okx: { rfqPublicTrades: async () => (calls.push('okx'), okxRaw), coinPerContract: () => 0.01 },
      deriveUnderlyings: () => ['BTC'],
      spots: () => ({ BTC: 50_000, ETH: 1_600 }),
      pairKeyFor: () => null,
      now: () => t,
      ...over,
    });
    return { store, calls, setNow: (v: number) => (t = v) };
  };

  it('dedupes across polls and lists newest first', async () => {
    const { store, calls } = make();
    await store.poll();
    await store.poll();
    expect(calls).toEqual(['derive:BTC', 'okx', 'derive:BTC', 'okx']);
    const all = store.list();
    expect(all).toHaveLength(3 + 5);
    expect(all.map((p) => p.ts)).toEqual([...all.map((p) => p.ts)].sort((a, b) => b - a));
    expect(store.list('ETH')).toHaveLength(1);
    expect(all.every((p) => !('id' in p))).toBe(true);
  });

  it('drops fills older than the retention and holds to the cap', async () => {
    const { store } = make({ retentionMs: now - 1798219100000 });
    await store.poll();
    expect(store.list().every((p) => p.ts >= 1798219100000)).toBe(true);
    const capped = make({ cap: 2 });
    await capped.store.poll();
    expect(capped.store.list()).toHaveLength(2);
  });

  it('backs off a failing venue and keeps reading the other', async () => {
    let fail = true;
    const calls: string[] = [];
    let t = now;
    const store = new RfqPrints({
      derive: { publicTradeHistory: async () => { calls.push('derive'); if (fail) throw new Error('429 Too Many Requests'); return deriveRaw; } },
      okx: { rfqPublicTrades: async () => (calls.push('okx'), okxRaw), coinPerContract: () => null },
      deriveUnderlyings: () => ['BTC', 'ETH'],
      spots: () => ({ BTC: 50_000, ETH: 1_600 }),
      pairKeyFor: () => null,
      pollMs: 60_000,
      now: () => t,
    });
    await store.poll();
    expect(calls).toEqual(['derive', 'okx']);
    expect(store.lastError.derive).toMatch(/429/);
    t += 60_000;
    await store.poll();
    expect(calls).toEqual(['derive', 'okx', 'okx']);
    fail = false;
    t += 60_001;
    await store.poll();
    expect(calls.filter((c) => c === 'derive')).toHaveLength(3);
    expect(store.lastError.derive).toBeNull();
  });
});
