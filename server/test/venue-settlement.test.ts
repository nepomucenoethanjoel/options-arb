import { describe, expect, it } from 'vitest';
import { settlementQuote, settlementWindowHours, usdtLevelRatio, type Venue } from '@options-arb/shared';
import { UsdtRate } from '../src/usdtRate';

describe("Derive's settlement window depends on the product (docs settlement.md, row 95)", () => {
  it('crypto 30-min TWAP; NVDA / WTI 2 min; US500 / US100 a 30-s futures VWAP; other venues unchanged', () => {
    expect(settlementWindowHours('derive', 'BTC')).toBe(0.5);
    expect(settlementWindowHours('derive', 'NVDA')).toBeCloseTo(2 / 60, 12);
    expect(settlementWindowHours('derive', 'WTI')).toBeCloseTo(2 / 60, 12);
    expect(settlementWindowHours('derive', 'US500')).toBeCloseTo(30 / 3600, 12);
    expect(settlementWindowHours('okx', 'BTC')).toBe(0.5);
    expect(settlementWindowHours('aevo', 'BTC')).toBe(0);
  });
});

describe('quote currency of the settlement price (row 129)', () => {
  const on = (u: string, q: 'USD' | 'USDT') =>
    (['derive', 'olive', 'coincall', 'hypercall', 'callput', 'deribit', 'okx', 'gate', 'paradex', 'aevo'] as Venue[]).filter((v) => settlementQuote(v, u) === q);

  it('BTC/ETH: Coincall, Hypercall, Callput and Gate on USDT; the rest on USD', () => {
    for (const u of ['BTC', 'ETH']) expect(on(u, 'USDT')).toEqual(['coincall', 'hypercall', 'callput', 'gate']);
  });

  it('stocks, indices and oil are on USD everywhere; the XAUT token is on USDT at Coincall and Gate', () => {
    for (const u of ['SPY', 'QQQ']) expect(settlementQuote('coincall', u)).toBe('USD');
    for (const u of ['NVDA', 'ANT', 'US500', 'XAUT']) expect([settlementQuote('hypercall', u), settlementQuote('callput', u)]).toEqual(['USD', 'USD']);
    expect(settlementQuote('gate', 'WTI')).toBe('USD');
    expect(on('XAUT', 'USDT')).toEqual(['coincall', 'gate']);
  });

  it('the ratio is buy level over sell level; null on one currency or without a rate', () => {
    expect(usdtLevelRatio('okx', 'hypercall', 'BTC', 0.9993)).toBeCloseTo(0.9993, 12);
    expect(usdtLevelRatio('hypercall', 'okx', 'BTC', 0.9993)).toBeCloseTo(1 / 0.9993, 12);
    expect(usdtLevelRatio('okx', 'derive', 'BTC', 0.9993)).toBeNull();
    expect(usdtLevelRatio('gate', 'hypercall', 'BTC', 0.9993)).toBeNull();
    expect(usdtLevelRatio('okx', 'hypercall', 'BTC', null)).toBeNull();
  });
});

describe('UsdtRate', () => {
  const ok = (px: string) => ({ code: '0', data: [{ instId: 'USDT-USD', idxPx: px }] });

  it('reads the OKX index, re-reads after the refresh time, and keeps the last value through failures', async () => {
    const replies: unknown[] = [ok('0.99928'), new Error('timeout'), ok('0'), { code: '50011', data: [] }, ok('0.9991')];
    let reads = 0;
    const rate = new UsdtRate(60_000, async () => {
      const r = replies[reads++];
      if (r instanceof Error) throw r;
      return r;
    });
    expect(rate.latest()).toBeNull();
    await rate.refresh(0);
    expect(rate.latest()).toBe(0.99928);
    await rate.refresh(59_000);
    expect(reads).toBe(1);
    for (const t of [60_000, 61_000, 62_000]) await rate.refresh(t);
    expect(rate.latest()).toBe(0.99928);
    await rate.refresh(63_000);
    expect(rate.latest()).toBe(0.9991);
  });

  it('shares one read between callers', async () => {
    let reads = 0;
    const rate = new UsdtRate(60_000, async () => (reads++, ok('0.999')));
    await Promise.all([rate.refresh(0), rate.refresh(0)]);
    expect(reads).toBe(1);
  });
});
