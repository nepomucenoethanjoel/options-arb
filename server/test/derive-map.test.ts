import { afterEach, describe, expect, it, vi } from 'vitest';
import { DERIVE_BUDGET_RECHECK_MS, DERIVE_FUTURE_SETTLED, DERIVE_LEGACY_BACKOFF_MS, DERIVE_SAFE_PACE, paceForBudget, expiryDateToTs, mapDeriveTicker, parseDeriveInstrumentName, DeriveAdapter } from '../src/adapters/derive';

describe('parseDeriveInstrumentName', () => {
  it('parses a standard option name', () => {
    expect(parseDeriveInstrumentName('ETH-20261030-2900-C')).toEqual({
      underlying: 'ETH',
      expiryDate: '20261030',
      strike: 2900,
      kind: 'call',
    });
  });

  it('parses fractional strikes using underscore decimals', () => {
    expect(parseDeriveInstrumentName('BTC-20261226-2400_5-P')).toMatchObject({ strike: 2400.5, kind: 'put' });
  });

  it('tolerates a trailing risk-universe id', () => {
    expect(parseDeriveInstrumentName('SOL-20261030-300-C-2')).toMatchObject({ strike: 300 });
  });

  it('rejects malformed names', () => {
    expect(parseDeriveInstrumentName('ETHUSDT-PERP')).toBeNull();
    expect(parseDeriveInstrumentName('ETH-20261030--C')).toBeNull();
  });
});

describe('expiryDateToTs', () => {
  it('anchors at 08:00 UTC', () => {
    const ts = expiryDateToTs('20261030');
    const d = new Date(ts);
    expect(d.toISOString()).toBe('2026-10-30T08:00:00.000Z');
  });
});

describe('mapDeriveTicker', () => {
  it('maps abbreviated slim keys to the normalized shape', () => {
    const q = mapDeriveTicker(
      'ETH-20261030-2900-C',
      {
        t: 1790533334393,
        b: 80.9,
        B: 12.5,
        a: 86.2,
        A: 3.1,
        M: 83.5,
        I: 2995.2,
        stats: { oi: 526.36 },
        option_pricing: { i: 0.583, d: 0.412, g: 0.0021, v: 3.4, t: -12.2, r: 0.9, f: 3002.1, df: 0.989 },
      },
      'derive:v3-rest',
    );
    expect(q.venue).toBe('derive');
    expect(q.bid).toBe(80.9);
    expect(q.ask).toBe(86.2);
    expect(q.mark).toBe(83.5);
    expect(q.indexPrice).toBe(2995.2);
    expect(q.iv).toBe(0.583);
    expect(q.ivSource).toBe('market');
    expect(q.greeks?.delta).toBe(0.412);
    expect(q.greeks?.vega).toBe(3.4);
    expect(q.forward).toBe(3002.1);
    expect(q.discountFactor).toBe(0.989);
    expect(q.openInterest).toBe(526.36);
    expect(q.source).toBe('derive:v3-rest');
  });

  it('treats zeroed books as absent (v3 zero-book quirk)', () => {
    const q = mapDeriveTicker(
      'ETH-20261030-2900-C',
      { t: 1, b: 0, B: 0, a: 0, A: 0, M: 83.5, option_pricing: { i: 0.583 } },
      'derive:v3-rest',
    );
    expect(q.bid).toBeNull();
    expect(q.ask).toBeNull();
    expect(q.bidSize).toBeNull();
    expect(q.askSize).toBeNull();
    expect(q.mark).toBe(83.5);
    expect(q.iv).toBe(0.583);
  });

  it('falls back to raw mark when option_pricing mark is missing', () => {
    const q = mapDeriveTicker('X', { t: 1, M: 42 }, 's');
    expect(q.mark).toBe(42);
  });
});

describe('DeriveAdapter.getInstruments', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a currency Derive does not list ("Instrument not found") is an empty chain, cached — not re-asked', async () => {
    const fetchMock = vi.fn(async (_url: string) => ({ ok: true, status: 200, text: async () => JSON.stringify({ error: { message: 'Instrument not found' } }) }));
    vi.stubGlobal('fetch', fetchMock);
    const a = new DeriveAdapter({ baseUrl: 'https://x', legacyUrl: 'https://y', bookSource: 'v3' });
    expect(await a.getInstruments('DOGE')).toEqual([]);
    expect(await a.getInstruments('DOGE')).toEqual([]);
    // the adapter's own budget read (public/getRateLimits) is not an instrument read
    expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('get_all_instruments'))).toHaveLength(1);
  });

  it('other errors still throw', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ error: { message: 'Rate limit exceeded' } }) })));
    await expect(new DeriveAdapter({ baseUrl: 'https://x', legacyUrl: 'https://y', bookSource: 'v3' }).getInstruments('BTC')).rejects.toThrow('Rate limit');
  });
});

describe('Derive future-settled products (rows 95, 105)', () => {
  // US500 Dec-18 7250-C as read 2026-12-09 07:31 UTC: index 7224.1, Derive forward 7296.8 (assigned future).
  const raw = { t: 1796801491000, b: '127.0', B: '1', a: '130.6', A: '1', I: '7224.1', option_pricing: { m: '128.8', i: '0.226', f: '7296.8' } };

  it('US500, US100 and WTI quotes carry wrapper_basis; spot-settled products do not', () => {
    expect([...DERIVE_FUTURE_SETTLED].sort()).toEqual(['US100', 'US500', 'WTI']);
    const q = mapDeriveTicker('US500-20261218-7250-C', raw as never, 'derive:v3-rest');
    expect(q.flags).toEqual(['wrapper_basis']);
    expect(q.forward).toBe(7296.8);
    expect(q.indexPrice).toBe(7224.1);
    expect(mapDeriveTicker('WTI-20261218-82-P', raw as never, 'derive:v3-rest').flags).toEqual(['wrapper_basis']);
    expect(mapDeriveTicker('ANT-20261218-120-C', raw as never, 'derive:v3-rest').flags).toBeUndefined();
    expect(mapDeriveTicker('NVDA-20261218-130-C', raw as never, 'derive:v3-rest').flags).toBeUndefined();
  });
});

describe('DeriveAdapter.getTickers legacy merge', () => {
  // Each legacy call spends a token from the shared 5 TPS budget: 135 expiries × 2 calls stretched
  // the VPS cycle to ~57 s while the legacy host answered 521 and v3 books were live (row 113).
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const ticker = (b: string, a: string) => ({ b, B: '1', a, A: '1', M: '100', I: '50000' });
  const route = (v3: Record<string, unknown>, legacy: Record<string, unknown> | 'down') =>
    vi.fn(async (url: string) => {
      if (url.startsWith('https://y')) {
        if (legacy === 'down') return { ok: false, status: 521, text: async () => 'error code: 521' };
        return { ok: true, status: 200, text: async () => JSON.stringify({ result: { tickers: legacy } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ result: { tickers: v3 } }) };
    });
  const legacyCalls = (m: ReturnType<typeof vi.fn>) => m.mock.calls.filter(([u]) => String(u).startsWith('https://y')).length;
  const adapter = () => new DeriveAdapter({ baseUrl: 'https://x', legacyUrl: 'https://y', bookSource: 'merge' });

  it('skips legacy when v3 already has a book on the expiry', async () => {
    const m = route({ 'BTC-20261225-50000-C': ticker('10', '12'), 'BTC-20261225-90000-C': ticker('0', '0') }, {});
    vi.stubGlobal('fetch', m);
    const qs = await adapter().getTickers('BTC', '20261225');
    expect(legacyCalls(m)).toBe(0);
    expect(qs.find((q) => q.instrumentId === 'BTC-20261225-50000-C')?.bid).toBe(10);
  });

  it('fills a fully zeroed v3 expiry from legacy', async () => {
    const m = route({ 'BTC-20261225-50000-C': ticker('0', '0') }, { 'BTC-20261225-50000-C': ticker('9', '11') });
    vi.stubGlobal('fetch', m);
    const qs = await adapter().getTickers('BTC', '20261225');
    expect(legacyCalls(m)).toBe(1);
    expect(qs[0]).toMatchObject({ bid: 9, ask: 11 });
  });

  it('backs off after a legacy failure, then probes once more', async () => {
    // the clock keeps running (the rate limiter waits on it); only the offset jumps
    const realNow = Date.now.bind(Date);
    let offset = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    const m = route({ 'BTC-20261225-50000-C': ticker('0', '0') }, 'down');
    vi.stubGlobal('fetch', m);
    const a = adapter();
    await a.getTickers('BTC', '20261225');
    await a.getTickers('BTC', '20261225');
    expect(legacyCalls(m)).toBe(1);
    offset = DERIVE_LEGACY_BACKOFF_MS + 1;
    const qs = await a.getTickers('BTC', '20261225');
    expect(legacyCalls(m)).toBe(2);
    expect(qs).toHaveLength(1);
  });
});

describe('Derive request pace from the live budget (row 114)', () => {
  // 135 expiries at the docs' 25 per 5 s took ~28 s a cycle; public/getRateLimits read 100 per 5 s
  // on 2026-12-19, one shared per-IP counter (41 consumed after 40 calls + the read).
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('paces at 80% of the live window budget, never below the docs-safe pace', () => {
    expect(paceForBudget(100)).toEqual({ minIntervalMs: 63, windowMs: 5_000, maxPerWindow: 80 });
    expect(paceForBudget(25)).toEqual(DERIVE_SAFE_PACE);
    expect(paceForBudget(null)).toEqual(DERIVE_SAFE_PACE);
    expect(paceForBudget(Number.NaN)).toEqual(DERIVE_SAFE_PACE);
  });

  const budgetThen = (tickers: () => unknown) =>
    vi.fn(async (url: string) => {
      if (String(url).endsWith('public/getRateLimits')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ result: { remaining_non_matching: { remainingPoints: 99, consumedPoints: 1 } } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(tickers()) };
    });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const tickers = { result: { tickers: { 'BTC-20261225-50000-C': { b: '10', B: '1', a: '12', A: '1', M: '11', I: '50000' } } } };

  it('reads the budget once and speeds up; re-reads only after the recheck interval', async () => {
    const m = budgetThen(() => tickers);
    vi.stubGlobal('fetch', m);
    const a = new DeriveAdapter({ baseUrl: 'https://x', legacyUrl: 'https://y', bookSource: 'v3' });
    expect(a.pace().maxPerWindow).toBe(DERIVE_SAFE_PACE.maxPerWindow);
    await a.getTickers('BTC', '20261225');
    await flush();
    expect(a.pace()).toEqual({ minIntervalMs: 63, windowMs: 5_000, maxPerWindow: 80 });
    await a.getTickers('BTC', '20261225');
    const reads = () => m.mock.calls.filter(([u]) => String(u).endsWith('public/getRateLimits')).length;
    expect(reads()).toBe(1);
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + DERIVE_BUDGET_RECHECK_MS + 1);
    await a.getTickers('BTC', '20261225');
    expect(reads()).toBe(2);
  });

  it('a rate-limit refusal drops back to the docs-safe pace', async () => {
    let refuse = false;
    const m = budgetThen(() => (refuse ? { error: { code: -32000, message: 'Rate limit exceeded' } } : tickers));
    vi.stubGlobal('fetch', m);
    const a = new DeriveAdapter({ baseUrl: 'https://x', legacyUrl: 'https://y', bookSource: 'v3' });
    await a.getTickers('BTC', '20261225');
    await flush();
    expect(a.pace().maxPerWindow).toBe(80);
    refuse = true;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(a.getTickers('BTC', '20261225')).rejects.toThrow('Rate limit');
    expect(a.pace()).toEqual(DERIVE_SAFE_PACE);
  });
});
