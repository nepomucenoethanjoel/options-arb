import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Signal } from '@options-arb/shared';
import { Alerter } from '../src/alerts';
import type { AppConfig } from '../src/config';

function sig(overrides: Partial<Signal> = {}): Signal {
  return {
    pairKey: 'ZEC-20261225-1700-C', underlying: 'ZEC', expiryDate: '20261225', expiryTs: 0,
    strike: 1700, kind: 'call', ivSpreadVols: 17.3, ivSpreadBps: 1342,
    entryPriceUsdc: 88.5, exitPriceUsdc: 105, edgeUsdc: 16.5, netEdgeUsdc: 15.6,
    netAfterCapitalUsdc: 6.1, costsUsdc: 0.8, capitalCostUsdc: 9.6,
    maxExecutableSize: 0.4855, totalNetUsdc: 2.45, roiApyPct: 5.1,
    expectedEntryUsdc: 95, expectedNetAfterCapitalUsdc: 0.2, expectedTotalNetUsdc: -0.4,
    settlementBasisUsdc: 5.2, syntheticCrossCheckUsdc: 26, crossCheckDeviationUsdc: -0.6,
    bookVsMarkUsdc: 10.4, score: 0.98, isOpportunity: true, isProfitable: true,
    buyVenue: 'olive', sellVenue: 'derive', flags: ['amm_pool_depth_unknown'], ts: 0,
    ...overrides,
  };
}

const base = {
  alertsEnabled: true,
  alertWebhookUrl: '',
  alertCooldownMs: 300_000,
  alertsExecutableOnly: true,
  telegramBotToken: '',
  telegramChatId: '',
  discordWebhookUrl: '',
  alertMinTotalUsdc: 0,
} as Partial<AppConfig> as AppConfig;

function lastPost() {
  const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls;
  const c = calls[calls.length - 1];
  return { url: String(c[0]), body: JSON.parse(c[1].body) as Record<string, unknown> };
}

describe('Alerter — transports and gating', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('does nothing when disabled or unconfigured', async () => {
    vi.stubGlobal('fetch', vi.fn());
    await new Alerter({ ...base, alertsEnabled: false }).process([sig()]);
    await new Alerter({ ...base }).process([sig()]); // enabled, no transport
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });

  it('posts to the Telegram Bot API with a readable message', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    await new Alerter({
      ...base,
      telegramBotToken: 'T0K',
      telegramChatId: '12345',
    }).process([sig({ expectedTotalNetUsdc: null, capitalUsdc: 1200 })]);
    const { url, body } = lastPost();
    expect(url).toBe('https://api.telegram.org/botT0K/sendMessage');
    expect(String(body.text)).toContain('size 0.4855 · $583 capital · APY 5% · $2.45 per $1,000');
    expect(body.chat_id).toBe('12345');
    expect(String(body.text)).toContain('ZEC-20261225-1700-C');
    expect(String(body.text)).toContain('17.3 vol pts');
    expect(String(body.text)).not.toContain('fill model');
  });

  it('lists the opportunity that pays most on $1,000 first, then those with unknown capital by total', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    const of = (pairKey: string, total: number, capitalUsdc: number | null) =>
      sig({ pairKey, netAfterCapitalUsdc: total, maxExecutableSize: 1, totalNetUsdc: total, expectedTotalNetUsdc: null, capitalUsdc });
    await new Alerter({ ...base, telegramBotToken: 'T0K', telegramChatId: '1' }).process([of('BIG', 120, 40_000), of('NOCAP-S', 5, null), of('SMALL', 14, 900), of('NOCAP-L', 60, null)]);
    const text = String(lastPost().body.text);
    expect([...text.matchAll(/🎯 (\S+)/g)].map((m) => m[1])).toEqual(['SMALL', 'BIG', 'NOCAP-L', 'NOCAP-S']);
  });

  it('notes the fill-model total when it prices the clip lower', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    await new Alerter({ ...base, telegramBotToken: 'T0K', telegramChatId: '1' }).process([sig()]);
    const { body } = lastPost();
    expect(String(body.text)).toContain('fill model: -0.4');
  });

  it('gates on the HONEST total (expected, not quoted) when a threshold is set', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    const alerter = new Alerter({
      ...base,
      telegramBotToken: 'T0K',
      telegramChatId: '1',
      alertMinTotalUsdc: 5,
    });
    // quoted $2.45, expected -$0.40 → honest is negative → suppressed.
    await alerter.process([sig()]);
    expect(fetchMock.mock.calls).toHaveLength(0);
    // no expected → honest = quoted $2.45 → still under $5.
    await alerter.process([sig({ pairKey: 'A', expectedTotalNetUsdc: null, expectedNetAfterCapitalUsdc: null })]);
    expect(fetchMock.mock.calls).toHaveLength(0);
    // honest clears the threshold → fires.
    await alerter.process([sig({ pairKey: 'B', totalNetUsdc: 9.9, expectedTotalNetUsdc: 7.2, expectedNetAfterCapitalUsdc: 1.4 })]);
    expect(fetchMock.mock.calls).toHaveLength(1);
  });

  it('posts to Discord as {username, content} — and wins over other transports', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    await new Alerter({
      ...base,
      discordWebhookUrl: 'https://discord.com/api/webhooks/1/abc',
      telegramBotToken: 'T0K',
      telegramChatId: '1',
      alertWebhookUrl: 'https://hooks.example/x',
    }).process([sig()]);
    expect(fetchMock.mock.calls).toHaveLength(1);
    const { url, body } = lastPost();
    expect(url).toBe('https://discord.com/api/webhooks/1/abc');
    expect(body.username).toBe('options-arb');
    expect(String(body.content)).toContain('ZEC-20261225-1700-C');
    expect(String(body.content)).toContain('fill model: -0.4');
  });

  it('keeps webhook transport for non-Telegram setups', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    await new Alerter({ ...base, alertWebhookUrl: 'https://hooks.example/x' }).process([sig()]);
    const { url, body } = lastPost();
    expect(url).toBe('https://hooks.example/x');
    expect(body.type).toBe('iv_spread_opportunity');
    expect(body.honestTotalUsdc).toBe(-0.4); // min(2.45, -0.4)
  });

  it('never alerts a row the headline excludes (reference venue, unpriced Olive fill)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    // The 2026-11-01 alert: olive→deribit, Deribit book size, no Olive fill model — "total 8817 USDC".
    await new Alerter({ ...base, telegramBotToken: 'T0K', telegramChatId: '1' }).process([
      sig({ pairKey: 'R1', sellVenue: 'deribit', flags: ['amm_pool_depth_unknown', 'reference_venue', 'settlement_asset_mismatch', 'fill_model_skipped'], expectedTotalNetUsdc: null }),
      sig({ pairKey: 'R2', flags: ['amm_pool_depth_unknown', 'fill_model_skipped'], expectedTotalNetUsdc: null }),
    ]);
    expect(fetchMock.mock.calls).toHaveLength(0);
  });

  it('skips non-opportunities, LP-only directions, untradeable books; cooldown dedupes', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    const alerter = new Alerter({ ...base, telegramBotToken: 'T0K', telegramChatId: '1' });
    await alerter.process([
      sig({ pairKey: 'X1', isOpportunity: false }),
      sig({ pairKey: 'X2', buyVenue: 'derive', sellVenue: 'olive', flags: ['direction_limited'] }),
      sig({ pairKey: 'X3', flags: ['one_sided'] }),
    ]);
    expect(fetchMock.mock.calls).toHaveLength(0);
    await alerter.process([sig({ pairKey: 'X4', expectedTotalNetUsdc: null })]);
    await alerter.process([sig({ pairKey: 'X4', expectedTotalNetUsdc: null })]); // within cooldown
    expect(fetchMock.mock.calls).toHaveLength(1);
  });

  it('a rejected send (HTTP 429) does not start the cooldown — the next cycle retries', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false, status: 429 }).mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const alerter = new Alerter({ ...base, telegramBotToken: 'T0K', telegramChatId: '1' });
    await alerter.process([sig({ expectedTotalNetUsdc: null })]);
    await alerter.process([sig({ expectedTotalNetUsdc: null })]);
    await alerter.process([sig({ expectedTotalNetUsdc: null })]); // delivered last time → cooled down
    expect(fetchMock.mock.calls).toHaveLength(2);
  });

  it('packs a cycle into ONE message, best honest total first; a cycle mid-send skips', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchMock = vi.fn(async () => {
      await gate;
      return { ok: true };
    });
    vi.stubGlobal('fetch', fetchMock);
    const alerter = new Alerter({ ...base, discordWebhookUrl: 'https://discord.com/api/webhooks/1/abc' });
    const first = alerter.process([
      sig({ pairKey: 'LOW', totalNetUsdc: 3, expectedTotalNetUsdc: null }),
      sig({ pairKey: 'HIGH', totalNetUsdc: 9, expectedTotalNetUsdc: null }),
    ]);
    await Promise.resolve();
    expect(fetchMock.mock.calls).toHaveLength(1); // one post for the whole cycle
    const second = alerter.process([sig({ pairKey: 'C', expectedTotalNetUsdc: null })]); // previous digest still posting
    release();
    await Promise.all([first, second]);
    expect(fetchMock.mock.calls).toHaveLength(1);
    const content = String(lastPost().body.content);
    expect(content).toMatch(/^options-arb — 2 new opportunities/);
    expect(content.indexOf('HIGH')).toBeLessThan(content.indexOf('LOW'));
    // both delivered → both cooled down; C was skipped, not dropped
    await alerter.process([
      sig({ pairKey: 'LOW', expectedTotalNetUsdc: null }),
      sig({ pairKey: 'HIGH', expectedTotalNetUsdc: null }),
      sig({ pairKey: 'C', expectedTotalNetUsdc: null }),
    ]);
    expect(fetchMock.mock.calls).toHaveLength(2);
    expect(String(lastPost().body.content)).toMatch(/^🎯 C — /); // a lone pair keeps the single-alert format
  });

  it('keeps each message under the transport limit; pairs that don’t fit go next cycle', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    const alerter = new Alerter({ ...base, discordWebhookUrl: 'https://discord.com/api/webhooks/1/abc' });
    const many = Array.from({ length: 30 }, (_, i) => sig({ pairKey: `P${i}`, expectedTotalNetUsdc: null }));
    const sent: string[] = [];
    for (let cycle = 0; cycle < 10 && sent.length < 30; cycle++) {
      await alerter.process(many);
      const content = String(lastPost().body.content);
      expect(content.length).toBeLessThanOrEqual(2000);
      sent.push(...[...content.matchAll(/🎯 (P\d+) /g)].map((m) => m[1]!));
    }
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    expect(new Set(sent).size).toBe(30); // every pair delivered exactly once
    expect(sent).toHaveLength(30);
  });

  it('a 429 with Retry-After pauses ALL sending until it expires', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 429, headers: new Headers({ 'retry-after': '30' }) })
        .mockResolvedValue({ ok: true });
      vi.stubGlobal('fetch', fetchMock);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const alerter = new Alerter({ ...base, discordWebhookUrl: 'https://discord.com/api/webhooks/1/abc' });
      await alerter.process([sig({ pairKey: 'A', expectedTotalNetUsdc: null })]);
      await alerter.process([sig({ pairKey: 'B', expectedTotalNetUsdc: null })]); // a different pair, still paused
      expect(fetchMock.mock.calls).toHaveLength(1);
      vi.setSystemTime(1_000_000 + 31_000);
      await alerter.process([sig({ pairKey: 'A', expectedTotalNetUsdc: null }), sig({ pairKey: 'B', expectedTotalNetUsdc: null })]);
      expect(fetchMock.mock.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads Telegram’s retry_after from the 429 body', async () => {
    vi.useFakeTimers({ now: 5_000_000 });
    try {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 429, headers: new Headers(), json: async () => ({ ok: false, parameters: { retry_after: 12 } }) })
        .mockResolvedValue({ ok: true });
      vi.stubGlobal('fetch', fetchMock);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const alerter = new Alerter({ ...base, telegramBotToken: 'T0K', telegramChatId: '1' });
      await alerter.process([sig({ pairKey: 'A', expectedTotalNetUsdc: null })]);
      vi.setSystemTime(5_000_000 + 11_000);
      await alerter.process([sig({ pairKey: 'A', expectedTotalNetUsdc: null })]);
      expect(fetchMock.mock.calls).toHaveLength(1);
      vi.setSystemTime(5_000_000 + 13_000);
      await alerter.process([sig({ pairKey: 'A', expectedTotalNetUsdc: null })]);
      expect(fetchMock.mock.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Alerter.sendTest', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('posts to every configured transport, even with alerts disabled, and reports each outcome', async () => {
    const fetchMock = vi.fn(async (url: string) => ({ ok: !url.includes('hook.example'), status: url.includes('hook.example') ? 500 : 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const results = await new Alerter({
      ...base, alertsEnabled: false, discordWebhookUrl: 'https://discord.example/x', alertWebhookUrl: 'https://hook.example/y',
    }).sendTest('hello');
    expect(results).toEqual([
      { transport: 'discord', ok: true },
      { transport: 'webhook', ok: false, error: 'HTTP 500' },
    ]);
    expect(JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body)).toEqual({ username: 'options-arb', content: 'hello' });
  });

  it('nothing configured → no sends', async () => {
    vi.stubGlobal('fetch', vi.fn());
    expect(await new Alerter(base).sendTest()).toEqual([]);
  });
});

describe('Alerter.notify — free-text notices', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('posts once through the preferred transport, only when alerts are enabled', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    expect(await new Alerter({ ...base, discordWebhookUrl: 'https://discord.example/w' }).notify('🌱 pool funded')).toBe(true);
    expect(lastPost()).toEqual({ url: 'https://discord.example/w', body: { username: 'options-arb', content: '🌱 pool funded' } });
    expect(await new Alerter({ ...base, alertsEnabled: false, discordWebhookUrl: 'https://discord.example/w' }).notify('x')).toBe(false);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('a failed post reports false instead of throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await new Alerter({ ...base, discordWebhookUrl: 'https://discord.example/w' }).notify('x')).toBe(false);
  });
});
