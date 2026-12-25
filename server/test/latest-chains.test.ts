import { describe, expect, it } from 'vitest';
import { LatestChains } from '../src/latestChains';
import { DeadlineError, isTimeout, withDeadline } from '../src/util';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('LatestChains', () => {
  it('waits for the first read: there is nothing to stand in', async () => {
    const c = new LatestChains<string>();
    const read = deferred<string>();
    const hold = Promise.resolve();
    const out = c.read('okx|BTC', () => read.promise, hold, 30_000);
    read.resolve('first');
    expect(await out).toBe('first');
  });

  it('a read slower than the hold uses the last result; the read lands for the next cycle', async () => {
    const c = new LatestChains<string>();
    await c.read('okx|BTC', async () => 'cycle 1', Promise.resolve(), 30_000);
    const slow = deferred<string>();
    const hold = deferred<void>();
    const out = c.read('okx|BTC', () => slow.promise, hold.promise, 30_000);
    hold.resolve();
    expect(await out).toBe('cycle 1');
    slow.resolve('cycle 2');
    await slow.promise;
    await Promise.resolve();
    expect(await c.read('okx|BTC', () => new Promise<string>(() => {}), Promise.resolve(), 30_000)).toBe('cycle 2');
  });

  it('a read faster than the hold is used', async () => {
    const c = new LatestChains<string>();
    await c.read('k', async () => 'old', Promise.resolve(), 30_000);
    expect(await c.read('k', async () => 'new', new Promise(() => {}), 30_000)).toBe('new');
  });

  it('starts no second read while one is in flight', async () => {
    const c = new LatestChains<string>();
    await c.read('k', async () => 'old', Promise.resolve(), 30_000);
    let starts = 0;
    const slow = deferred<string>();
    const start = () => {
      starts++;
      return slow.promise;
    };
    await c.read('k', start, Promise.resolve(), 30_000);
    await c.read('k', start, Promise.resolve(), 30_000);
    expect(starts).toBe(1);
    slow.resolve('new');
  });

  it('a result older than maxAge does not stand in', async () => {
    const c = new LatestChains<string>();
    await c.read('k', async () => 'old', Promise.resolve(), 30_000);
    const slow = deferred<string>();
    const out = c.read('k', () => slow.promise, Promise.resolve(), 30_000, Date.now() + 31_000);
    let settled = false;
    void out.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 5));
    expect(settled).toBe(false);
    slow.resolve('new');
    expect(await out).toBe('new');
  });

  it('a failed read empties the slot instead of falling back to an older result', async () => {
    const c = new LatestChains<string>();
    await c.read('k', async () => 'old', Promise.resolve(), 30_000);
    await expect(c.read('k', async () => Promise.reject(new Error('429')), new Promise(() => {}), 30_000)).rejects.toThrow('429');
    const next = deferred<string>();
    const out = c.read('k', () => next.promise, Promise.resolve(), 30_000);
    next.resolve('fresh');
    expect(await out).toBe('fresh');
  });

  it('a read failing after the hold already used the last result is not an unhandled rejection', async () => {
    const c = new LatestChains<string>();
    await c.read('k', async () => 'old', Promise.resolve(), 30_000);
    const slow = deferred<string>();
    expect(await c.read('k', () => slow.promise, Promise.resolve(), 30_000)).toBe('old');
    slow.reject(new Error('timeout'));
    await new Promise((r) => setTimeout(r, 5));
  });

  it('a read that times out lets the last result (≤ maxAge) stand in, for this cycle and the next (row 122)', async () => {
    const c = new LatestChains<string>();
    await c.read('k', async () => 'old', Promise.resolve(), 30_000);
    const never = new Promise<void>(() => {});
    expect(await c.read('k', async () => Promise.reject(new DeadlineError('k: no answer within 12000 ms')), never, 30_000)).toBe('old');
    const fetchTimeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    expect(await c.read('k', async () => Promise.reject(fetchTimeout), never, 30_000)).toBe('old');
    const next = deferred<string>();
    const out = c.read('k', () => next.promise, Promise.resolve(), 30_000);
    expect(await out).toBe('old'); // still standing in while the next read runs
    next.resolve('fresh');
    await next.promise;
    await Promise.resolve();
    expect(await c.read('k', () => new Promise<string>(() => {}), Promise.resolve(), 30_000)).toBe('fresh');
  });

  it('a timed-out read with nothing recent enough to stand in still fails', async () => {
    const c = new LatestChains<string>();
    await c.read('k', async () => 'old', Promise.resolve(), 30_000);
    await expect(
      c.read('k', async () => Promise.reject(new DeadlineError('slow')), new Promise(() => {}), 30_000, Date.now() + 31_000),
    ).rejects.toThrow('slow');
  });
});

describe('isTimeout', () => {
  it("is true for withDeadline's error and fetch's own timeout, false for an error answer", async () => {
    const e = await withDeadline(new Promise(() => {}), 5, 'x').catch((err: unknown) => err);
    expect(isTimeout(e)).toBe(true);
    const signal = AbortSignal.timeout(1); // fetch rejects with this signal's reason
    // Wait for the abort itself: a fixed sleep can win the race against the signal's timer under load.
    await new Promise((r) => (signal.aborted ? r(null) : signal.addEventListener('abort', r, { once: true })));
    expect(isTimeout(signal.reason)).toBe(true);
    expect(isTimeout(new Error('HTTP 429'))).toBe(false);
    expect(isTimeout(null)).toBe(false);
  });
});
