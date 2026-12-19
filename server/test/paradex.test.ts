import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bsPrice } from '@options-arb/shared';
import { PARADEX_BASES, ParadexAdapter, mapParadexChain, parseParadexMarket } from '../src/adapters/paradex';
import { feeModels } from '../src/signals/fees';

/** Trimmed real responses captured 2026-11-06 (GET /v1/markets + /v1/markets/summary?market=ALL). */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/paradex-btc.json', import.meta.url), 'utf8'));
const markets = fixture.markets.results;
const summary = fixture.summary.results;

describe('Paradex markets', () => {
  it('parses dated crypto options at their 08:00 UTC expiry', () => {
    const m = markets.find((x: { symbol: string }) => x.symbol === 'BTC-USD-7NOV26-76000-C');
    expect(parseParadexMarket(m, 'BTC')).toEqual({
      venue: 'paradex', instrumentId: 'BTC-USD-7NOV26-76000-C', underlying: 'BTC',
      expiryTs: Date.UTC(2026, 10, 7, 8), expiryDate: '20261107', strike: 76000, kind: 'call',
    });
    expect(parseParadexMarket(m, 'ETH')).toBeNull();
  });

  it('skips unmapped bases, an expiry on another date than the name, perpetual options and RFQ-only markets', () => {
    const m = markets.find((x: { symbol: string }) => x.symbol === 'BTC-USD-7NOV26-76000-C');
    expect(parseParadexMarket({ ...m, symbol: 'XAU-USD-7NOV26-4000-C', base_currency: 'XAU', expiry_at: Date.UTC(2026, 10, 7, 16) }, 'XAU')).toBeNull();
    expect(parseParadexMarket({ ...m, expiry_at: Date.UTC(2026, 10, 8, 8) }, 'BTC')).toBeNull();
    // The hour is Paradex's own (row 105): the same date at another hour is that market's expiry.
    expect(parseParadexMarket({ ...m, expiry_at: Date.UTC(2026, 10, 7, 16) }, 'BTC')).toMatchObject({ expiryTs: Date.UTC(2026, 10, 7, 16) });
    expect(parseParadexMarket({ ...m, funding_period_hours: 8 }, 'BTC')).toBeNull();
    expect(parseParadexMarket({ ...m, trading_mode: 'RFQ_ONLY' }, 'BTC')).toBeNull();
  });
});

describe('Paradex chain mapping (live fixture)', () => {
  const { instruments, quotes } = mapParadexChain(markets, summary, 'BTC', 0);

  it('a second underlying on the same read reuses the index without sharing instrument objects', () => {
    const again = mapParadexChain(markets, summary, 'BTC', 0);
    expect(again.instruments).toEqual(instruments);
    again.instruments[0]!.strike = -1;
    expect(mapParadexChain(markets, summary, 'BTC', 0).instruments[0]!.strike).toBe(instruments[0]!.strike);
    expect(mapParadexChain(markets, summary, 'ETH', 0).instruments.every((i) => i.underlying === 'ETH')).toBe(true);
  });

  it('prices are USD per coin, sizes in coin; a blank bid is a missing side', () => {
    expect(instruments).toHaveLength(3);
    const p = quotes.find((q) => q.instrumentId === 'BTC-USD-10NOV26-76000-P')!;
    expect(p).toMatchObject({ venue: 'paradex', bid: 1063.24, bidSize: 1, ask: 1277.99, askSize: 1, source: 'paradex:rest' });
    const c = quotes.find((q) => q.instrumentId === 'BTC-USD-25DEC26-135000-C')!;
    expect(c).toMatchObject({ bid: null, bidSize: null, ask: 620, askSize: 1 });
  });

  it('marks are Black-Scholes-consistent per coin at Paradex\'s spot and IV (units check)', () => {
    const at = Date.parse(fixture.capturedAt);
    for (const id of ['BTC-USD-10NOV26-76000-P', 'BTC-USD-7NOV26-76000-C']) {
      const q = quotes.find((x) => x.instrumentId === id)!;
      const i = instruments.find((x) => x.instrumentId === id)!;
      const bs = bsPrice({ forward: q.indexPrice!, strike: i.strike, tauYears: (i.expiryTs - at) / (365 * 86_400_000), vol: q.iv!, discountFactor: 1, kind: i.kind });
      expect(Math.abs(bs / q.mark! - 1)).toBeLessThan(0.03);
    }
  });
});

describe('ParadexAdapter.getChain', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('one ALL-summary read serves every underlying in the same cycle; unmapped bases are not read', async () => {
    const fetchMock = vi.fn(async (url: string) => ({ ok: true, json: async () => (String(url).includes('/summary') ? fixture.summary : fixture.markets) }));
    vi.stubGlobal('fetch', fetchMock);
    const a = new ParadexAdapter('https://x');
    await Promise.all([a.getChain('BTC'), a.getChain('ETH'), a.getChain('SOL')]);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('/summary'))).toHaveLength(1);
    expect(await a.getChain('XAU')).toEqual({ instruments: [], quotes: [] });
    expect(a.getHealth().status).toBe('ok');
  });

  it('one market-list read for every underlying; an expired list keeps serving while it refreshes', async () => {
    const fetchMock = vi.fn(async (url: string) => ({ ok: true, json: async () => (String(url).includes('/summary') ? fixture.summary : fixture.markets) }));
    vi.stubGlobal('fetch', fetchMock);
    const a = new ParadexAdapter('https://x');
    const marketReads = () => fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/markets')).length;
    const [fresh] = await Promise.all(['BTC', 'ETH', 'SOL', 'HYPE', 'ZEC'].map((u) => a.getChain(u)));
    expect(marketReads()).toBe(1);

    // A moving clock 11 min ahead: a frozen Date.now stalls the rate limiter's wait loop.
    const realNow = Date.now.bind(Date);
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 11 * 60_000);
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/markets')) await gate;
      return { ok: true, json: async () => (String(url).includes('/summary') ? fixture.summary : fixture.markets) };
    });
    // The refresh is held: chains still map from the expired list instead of waiting on it.
    // (The fixture is a BTC capture: BTC is the chain with instruments.)
    const [btc] = await Promise.all(['BTC', 'ETH', 'SOL'].map((u) => a.getChain(u)));
    expect(btc!.instruments.length).toBe(fresh.instruments.length);
    expect(btc!.instruments.length).toBeGreaterThan(0);
    expect(marketReads()).toBe(2);
    release();
    spy.mockRestore();
  });

  it('the ALL summary gets a deadline sized for its ~9.7 MB body', async () => {
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/summary') && init?.signal) signals.push(init.signal);
      return { ok: true, json: async () => (String(url).includes('/summary') ? fixture.summary : fixture.markets) };
    });
    vi.stubGlobal('fetch', fetchMock);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await new ParadexAdapter('https://x').getChain('BTC');
    expect(signals).toHaveLength(1);
    expect(timeout.mock.calls.map(([ms]) => ms)).toContain(25_000);
    timeout.mockRestore();
  });
});

describe('Paradex fee model', () => {
  const fee = feeModels({ deriveTakerFeeBps: 3, oliveFeeNotionalBps: 2.5, oliveFeePremiumPct: 10, solanaFeeUsdc: 0.05 }).paradex!;
  const ctx = { notional: 80_000, underlying: 'BTC', kind: 'call' as const, strike: 82_000, tteDays: 7, side: 'buy' as const };

  it('0.01% of notional capped at 12.5% of premium, plus 0.0075% settlement in the money', () => {
    expect(fee.perContract({ ...ctx, legPrice: 500 })).toBeCloseTo(8, 9);
    expect(fee.perContract({ ...ctx, legPrice: 40 })).toBeCloseTo(5, 9);
    expect(fee.perContract({ ...ctx, strike: 70_000, legPrice: 10_500 })).toBeCloseTo(8 + 6, 9);
  });
});

/** Trimmed real TradFi responses captured Sunday 2026-11-22 (books empty in closing hours) — row 96. */
const tradfi = JSON.parse(readFileSync(new URL('./fixtures/paradex-tradfi.json', import.meta.url), 'utf8'));
const DEC11_16 = Date.UTC(2026, 11, 11, 16);

describe('Paradex TradFi options (equities, gold) — listed at 16:00 UTC on 2026-11-22', () => {
  const tm = tradfi.markets.results;
  const find = (sym: string) => tm.find((x: { symbol: string }) => x.symbol === sym);

  it('parses equity options at their 16:00 UTC expiry; MSTR too', () => {
    expect(parseParadexMarket(find('META-USD-11DEC26-470-C'), 'META')).toMatchObject({ underlying: 'META', expiryTs: DEC11_16, expiryDate: '20261211', strike: 470, kind: 'call' });
    expect(parseParadexMarket(find('MSTR-USD-11DEC26-100-P'), 'MSTR')).toMatchObject({ underlying: 'MSTR', strike: 100, kind: 'put' });
    expect(parseParadexMarket({ ...find('META-USD-11DEC26-470-C'), expiry_at: Date.UTC(2026, 11, 12, 16) }, 'META')).toBeNull();
  });

  it("XAU gold maps to the app's XAUT row and carries wrapper_basis", () => {
    expect(PARADEX_BASES.XAUT).toEqual({ base: 'XAU', flags: ['wrapper_basis'] });
    expect(parseParadexMarket(find('XAU-USD-11DEC26-3100-C'), 'XAUT')).toMatchObject({ underlying: 'XAUT', instrumentId: 'XAU-USD-11DEC26-3100-C' });
    const { quotes } = mapParadexChain(tm, tradfi.summary.results, 'XAUT', 0);
    expect(quotes).toHaveLength(2);
    expect(quotes.every((q) => q.flags?.includes('wrapper_basis'))).toBe(true);
  });

  it('in closing hours the book is empty: marks and the underlying price only', () => {
    const { quotes } = mapParadexChain(tm, tradfi.summary.results, 'META', 0);
    const c = quotes.find((q) => q.instrumentId === 'META-USD-11DEC26-470-C')!;
    expect(c).toMatchObject({ bid: null, bidSize: null, ask: null, askSize: null, indexPrice: 574.08 });
    expect(c.mark).toBeCloseTo(109.16586799, 6);
    expect(c.flags).toBeUndefined();
  });
});

/** Trimmed real responses captured 2026-12-09 ~07:20 UTC (US pre-market: books empty) — row 105. */
const dec9 = JSON.parse(readFileSync(new URL('./fixtures/paradex-tradfi-2026-12-09.json', import.meta.url), 'utf8'));

describe('Paradex TradFi options — 21:00 UTC since December (row 105)', () => {
  const tm = dec9.markets.results;
  const find = (sym: string) => tm.find((x: { symbol: string }) => x.symbol === sym);
  const DEC18_21 = Date.UTC(2026, 11, 18, 21);

  it('equities, ANT and US500 expire 21:00 UTC — the same instant as Derive and Hypercall', () => {
    expect(parseParadexMarket(find('ANT-USD-18DEC26-120-C'), 'ANT')).toEqual({
      venue: 'paradex', instrumentId: 'ANT-USD-18DEC26-120-C', underlying: 'ANT', expiryTs: DEC18_21, expiryDate: '20261218', strike: 120, kind: 'call',
    });
    for (const [sym, u] of [['US500-USD-18DEC26-7200-C', 'US500'], ['TSLA-USD-18DEC26-360-C', 'TSLA'], ['LLY-USD-18DEC26-1400-P', 'LLY'], ['NVDA-USD-18DEC26-130-C', 'NVDA']]) {
      expect(parseParadexMarket(find(sym), u)).toMatchObject({ underlying: u, expiryTs: DEC18_21 });
    }
  });

  it('the Christmas Eve early close expires 18:00 UTC', () => {
    expect(parseParadexMarket(find('ANT-USD-24DEC26-120-C'), 'ANT')).toMatchObject({ expiryTs: Date.UTC(2026, 11, 24, 18), expiryDate: '20261224' });
  });

  it("CL oil maps to the app's WTI row at 19:30 UTC (Derive's WTI expiry) and carries wrapper_basis", () => {
    expect(parseParadexMarket(find('CL-USD-18DEC26-82-C'), 'WTI')).toMatchObject({ underlying: 'WTI', expiryTs: Date.UTC(2026, 11, 18, 19, 30), strike: 82 });
    const { quotes } = mapParadexChain(tm, dec9.summary.results, 'WTI', 0);
    expect(quotes).toHaveLength(1);
    expect(quotes[0]!.flags).toEqual(['wrapper_basis']);
  });

  it('pre-market the books are empty: marks and underlying only', () => {
    const { quotes } = mapParadexChain(tm, dec9.summary.results, 'ANT', 0);
    expect(quotes).toHaveLength(3);
    expect(quotes.every((q) => q.bid == null && q.ask == null && q.mark != null && q.indexPrice != null)).toBe(true);
  });
});

const dec16 = JSON.parse(readFileSync(new URL('./fixtures/paradex-tradfi-2026-12-16.json', import.meta.url), 'utf8'));

describe('Paradex families listed by 2026-12-16 (row 112)', () => {
  const tm = dec16.markets.results;
  const find = (sym: string) => tm.find((x: { symbol: string }) => x.symbol === sym);

  it('stocks expire 21:00 UTC with Hypercall; STRK at the crypto 08:00', () => {
    for (const [sym, u] of [['AAPL-USD-16DEC26-329-C', 'AAPL'], ['AMZN-USD-16DEC26-252-P', 'AMZN'], ['MSFT-USD-16DEC26-424-C', 'MSFT'], ['AMD-USD-16DEC26-430-P', 'AMD'], ['SNDK-USD-16DEC26-84-C', 'SNDK'], ['NET-USD-16DEC26-350-C', 'NET']]) {
      expect(parseParadexMarket(find(sym), u)).toMatchObject({ underlying: u, expiryTs: Date.UTC(2026, 11, 16, 21), expiryDate: '20261216' });
    }
    expect(parseParadexMarket(find('NKE-USD-17DEC26-34-P'), 'NKE')).toMatchObject({ expiryTs: Date.UTC(2026, 11, 17, 21), strike: 34, kind: 'put' });
    expect(parseParadexMarket(find('STRK-USD-17DEC26-0_042-C'), 'STRK')).toMatchObject({ expiryTs: Date.UTC(2026, 11, 17, 8) });
  });

  it('a fractional strike is written with an underscore; the strike comes from strike_price', () => {
    expect(parseParadexMarket(find('BB-USD-17DEC26-11_5-C'), 'BB')).toMatchObject({ instrumentId: 'BB-USD-17DEC26-11_5-C', strike: 11.5, kind: 'call' });
    expect(parseParadexMarket(find('STRK-USD-17DEC26-0_042-P'), 'STRK')).toMatchObject({ strike: 0.042, kind: 'put' });
    // Families already read lost these too (2026-12-16: NEAR 74 of 86 contracts, HYPE 52, CL 48, MSTR 14).
    const near = { ...find('BB-USD-17DEC26-11_5-C'), symbol: 'NEAR-USD-17DEC26-1_6-P', base_currency: 'NEAR', strike_price: '1.6', option_type: 'PUT', expiry_at: Date.UTC(2026, 11, 17, 8) };
    expect(parseParadexMarket(near, 'NEAR')).toMatchObject({ underlying: 'NEAR', strike: 1.6, kind: 'put' });
  });

  it('maps each family to quotes at its own spot and IV', () => {
    for (const u of ['AAPL', 'AMZN', 'MSFT', 'AMD', 'SNDK', 'NET', 'NKE', 'BB', 'STRK']) {
      const { instruments, quotes } = mapParadexChain(tm, dec16.summary.results, u, 0);
      expect(instruments).toHaveLength(2);
      for (const q of quotes) {
        expect(q.indexPrice).toBeGreaterThan(0);
        expect(q.iv).toBeGreaterThan(0);
        expect(q.flags ?? []).not.toContain('wrapper_basis');
      }
    }
  });
});
