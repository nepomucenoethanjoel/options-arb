import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HYPERCALL_FAST_PACE, HYPERCALL_SAFE_PACE, HYPERCALL_SYMBOLS, HypercallAdapter, mapHypercallSummary } from '../src/adapters/hypercall';

/** Trimmed real options-summary (ETH, include_rfq_provider_quotes=true) captured 2026-10-28. */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/hypercall-eth.json', import.meta.url), 'utf8'));

describe('Hypercall mapping (live fixture)', () => {
  it('takes the RFQ maker quote as the book, with sizes, maker timestamp and single_maker', () => {
    const { instrument, quote } = mapHypercallSummary(fixture.result[0], 'ETH')!;
    expect(instrument).toEqual({
      venue: 'hypercall',
      instrumentId: 'ETH-20261029-2100-C',
      underlying: 'ETH',
      expiryTs: Date.UTC(2026, 9, 29, 8),
      expiryDate: '20261029',
      strike: 2100,
      kind: 'call',
    });
    expect(quote).toMatchObject({
      bid: 257.35200000000003,
      bidSize: 7.304682,
      ask: 314.17900000000003,
      askSize: 7.304682,
      ts: 1793176172104,
      mark: 285.76550000000003,
      indexPrice: 2374.6,
      ivSource: 'model',
      flags: ['single_maker'],
      theoreticalPrice: 275.27048326015984,
    });
  });

  it('no maker quotes → no book, and mark_price 0 means no mark', () => {
    const { quote } = mapHypercallSummary(fixture.result[2], 'ETH')!;
    expect(quote.bid).toBeNull();
    expect(quote.ask).toBeNull();
    expect(quote.mark).toBeNull();
    expect(quote.flags).toBeUndefined();
    // The model price is published even with no maker quote.
    expect(quote.theoreticalPrice).toBe(625.1152709810467);
  });

  it('picks the best bid and ask across makers; two wallets drop single_maker', () => {
    const raw = {
      ...fixture.result[0],
      rfq_provider_quotes: [
        { wallet: '0xA', bid_price: '250', ask_price: '320', max_bid_size: '1', max_ask_size: '2', updated_at: 10 },
        { wallet: '0xB', bid_price: '260', ask_price: '330', max_bid_size: '3', max_ask_size: '4', updated_at: 5 },
      ],
    };
    const { quote } = mapHypercallSummary(raw, 'ETH')!;
    expect(quote).toMatchObject({ bid: 260, bidSize: 3, ask: 320, askSize: 2, ts: 5 });
    expect(quote.flags).toBeUndefined();
  });
});

describe('HypercallAdapter.getChain', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a 429 slows the adapter to the safe pace and fails only that read (row 115)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      String(url).includes('/markets')
        ? { ok: true, status: 200, json: async () => ({ data: [{ underlying: 'BTC' }] }) }
        : { ok: false, status: 429, headers: new Headers({ 'retry-after': '0' }), json: async () => ({}) },
    ));
    const a = new HypercallAdapter('https://x');
    expect(a.limiter.pace()).toEqual(HYPERCALL_FAST_PACE);
    await expect(a.getChain('BTC')).rejects.toThrow('HTTP 429');
    expect(a.limiter.pace()).toEqual(HYPERCALL_SAFE_PACE);
  });

  it('maps the result array and marks health ok; an empty result (SOL) is an empty chain', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true,
      json: async () => (String(url).includes('currency=ETH') ? fixture : { jsonrpc: '2.0', result: [] }),
    })));
    const a = new HypercallAdapter('https://x');
    expect((await a.getChain('ETH')).quotes).toHaveLength(3);
    expect(await a.getChain('SOL')).toEqual({ instruments: [], quotes: [] });
    expect(a.getHealth().status).toBe('ok');
  });

  it('skips underlyings the /markets listing does not carry (live shape 2026-11-19), one listing read for concurrent calls', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url));
      return {
        ok: true,
        json: async () =>
          String(url).endsWith('/markets')
            ? { success: true, data: [{ underlying: 'AAPL' }, { underlying: 'ETH' }, { underlying: 'NVDA' }] }
            : String(url).includes('currency=ETH') ? fixture : { jsonrpc: '2.0', result: [] },
      };
    }));
    const a = new HypercallAdapter('https://x');
    const [tsla, eth, sol] = await Promise.all([a.getChain('TSLA'), a.getChain('ETH'), a.getChain('SOL')]);
    expect(tsla).toEqual({ instruments: [], quotes: [] });
    expect(sol).toEqual({ instruments: [], quotes: [] });
    expect(eth.quotes).toHaveLength(3);
    expect(urls.filter((u) => u.endsWith('/markets'))).toHaveLength(1);
    expect(urls.filter((u) => u.includes('options-summary'))).toEqual(['https://x/options-summary?currency=ETH&kind=option&include_rfq_provider_quotes=true']);
  });

  it('queries every underlying when the listing is unavailable', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url));
      return String(url).endsWith('/markets') ? { ok: false, json: async () => ({}) } : { ok: true, json: async () => ({ jsonrpc: '2.0', result: [] }) };
    }));
    const a = new HypercallAdapter('https://x');
    await a.getChain('TSLA');
    expect(urls.some((u) => u.includes('options-summary?currency=TSLA'))).toBe(true);
  });
});

/** SP500 Dec-18 7200 strike captured 2026-12-09 ~07:20 UTC (maker wallet replaced) — row 105. */
const sp500 = JSON.parse(readFileSync(new URL('./fixtures/hypercall-sp500.json', import.meta.url), 'utf8'));

describe('Hypercall index symbols', () => {
  it("SP500 maps to the app's US500 row at 21:00 UTC; the venue's own symbol stays the instrument id", () => {
    expect(HYPERCALL_SYMBOLS).toEqual({ US500: 'SP500', US100: 'XYZ100', XAUT: 'GOLD' });
    const { instrument, quote } = mapHypercallSummary(sp500.result[0], 'US500')!;
    expect(instrument).toEqual({ venue: 'hypercall', instrumentId: 'SP500-20261218-7200-C', underlying: 'US500', expiryTs: Date.UTC(2026, 11, 18, 21), expiryDate: '20261218', strike: 7200, kind: 'call' });
    expect(quote).toMatchObject({ bid: 103.578, indexPrice: 7219.4, flags: ['single_maker'] });
    expect(quote.ask).toBeCloseTo(114.838, 9);
    expect(mapHypercallSummary(sp500.result[0], 'SP500', 'US500')).toBeNull();
  });

  it('reads the venue symbol and labels rows with the app underlying', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url));
      return { ok: true, json: async () => (String(url).endsWith('/markets') ? { data: [{ underlying: 'SP500' }] } : { result: sp500.result }) };
    }));
    try {
      const { instruments } = await new HypercallAdapter('https://x').getChain('US500');
      expect(instruments.map((i) => i.underlying)).toEqual(['US500', 'US500']);
      expect(urls.some((u) => u.includes('currency=SP500'))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** GOLD Dec-21 3450 C/P captured 2026-12-20 (maker wallet and token addresses replaced) — row 117. */
const gold = JSON.parse(readFileSync(new URL('./fixtures/hypercall-gold.json', import.meta.url), 'utf8'));

describe('Hypercall GOLD', () => {
  it("maps to the app's XAUT row flagged wrapper_basis (spot gold, not the token), keeping single_maker", () => {
    const { instrument, quote } = mapHypercallSummary(gold.result[0], 'XAUT')!;
    expect(instrument).toMatchObject({ venue: 'hypercall', instrumentId: 'GOLD-20261221-3450-C', underlying: 'XAUT', strike: 3450, kind: 'call' });
    expect(quote.flags).toEqual(['single_maker', 'wrapper_basis']);
    expect(mapHypercallSummary(gold.result[0], 'GOLD', 'GOLD')!.quote.flags).toEqual(['single_maker']);
  });
});
