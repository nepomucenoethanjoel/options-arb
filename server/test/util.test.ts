import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackoffLimiter, ListedUnderlyings, fetchWithTimeout, withDeadline } from '../src/util';

describe('withDeadline', () => {
  it('passes a prompt answer through and rejects a slow one at the deadline', async () => {
    await expect(withDeadline(Promise.resolve(7), 50, 'fast')).resolves.toBe(7);
    const t0 = Date.now();
    await expect(withDeadline(new Promise(() => {}), 50, 'okx chain BTC')).rejects.toThrow('okx chain BTC: no answer within 50 ms');
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});

let server: Server | null = null;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  server = createServer(handler);
  return new Promise((r) => server!.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`)));
}

describe('fetchWithTimeout', () => {
  it('aborts a request whose server never answers', async () => {
    const url = await listen(() => {}); // hangs forever
    const t0 = Date.now();
    await expect(fetchWithTimeout(url, {}, 200)).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(2_000);
    server!.closeAllConnections();
  });

  it('bounds the body read too, not just the headers', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200);
      res.write('{"partial":'); // never ends
    });
    const res = await fetchWithTimeout(url, {}, 200);
    await expect(res.text()).rejects.toThrow();
    server!.closeAllConnections();
  });

  it('passes normal responses through', async () => {
    const url = await listen((_req, res) => res.end('ok'));
    expect(await (await fetchWithTimeout(url)).text()).toBe('ok');
  });
});

describe('BackoffLimiter (row 115)', () => {
  afterEach(() => vi.restoreAllMocks());
  const fast = { minIntervalMs: 200, windowMs: 2_000, maxPerWindow: 10 };
  const safe = { minIntervalMs: 250, windowMs: 2_000, maxPerWindow: 5 };

  it('runs fast, drops to the safe pace on a 429, waits out Retry-After, and speeds up after the hold', async () => {
    const l = new BackoffLimiter(fast, safe, 60_000);
    expect(l.pace()).toEqual(fast);
    l.throttled(120);
    expect(l.pace()).toEqual(safe);
    expect(l.isThrottled()).toBe(true);
    const t0 = Date.now();
    await l.acquire();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_001);
    await l.acquire();
    expect(l.pace()).toEqual(fast);
    expect(l.isThrottled()).toBe(false);
  });

  it('ignores a missing or absurd Retry-After', () => {
    const l = new BackoffLimiter(fast, safe, 1_000);
    l.throttled(Number.NaN);
    l.throttled(-5);
    expect(l.isThrottled()).toBe(true);
    expect(l.pace()).toEqual(safe);
  });
});

describe('ListedUnderlyings', () => {
  it('loads once per ttl, keeps the last list when a refresh fails, and answers null before any load', async () => {
    let calls = 0;
    let fail = true;
    const l = new ListedUnderlyings(async () => {
      calls++;
      if (fail) throw new Error('down');
      return ['BTC', 'SOL'];
    }, 1000);
    expect(await l.has('BTC', 0)).toBeNull();
    fail = false;
    expect(await l.has('BTC', 1)).toBe(true); // nothing loaded yet: retried at once
    expect(await l.has('NVDA', 2)).toBe(false);
    expect(calls).toBe(2);
    fail = true;
    expect(await l.has('SOL', Date.now() + 5000)).toBe(true); // refresh failed: last list stands
    expect(calls).toBe(3);
  });
});
