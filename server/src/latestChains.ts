import { isTimeout } from './util';

/**
 * Latest venue read per key (venue × underlying), with at most one read in flight. A cycle that
 * already has a recent result does not wait for a slow venue past `holdUntil` (Derive's read, which
 * the cycle needs anyway): the previous result stands in and the read in flight lands for the next
 * cycle. Quotes keep their own timestamps, so staleness flags and the drawer's quote ages stay true.
 * A read that times out is a slow read too: the last result (≤ maxAge) stands in and stays for the next
 * cycle. On the VPS every venue answers in < 1 s when the box is idle, but with its 2 vCPUs ~80% busy
 * (2026-12-23 02:00–05:30 UTC, shared with other apps) reads ran past the 12-s deadline in bursts — one slow
 * shared read (Paradex's summary, Callput's feed) failing every underlying at once — and each emptied the
 * venue for that cycle and the next (row 122). A read that answers with an error still empties the chain.
 */
export class LatestChains<T> {
  private readonly slots = new Map<string, { ts: number; value: T | null; inflight: Promise<T> | null }>();

  read(key: string, start: () => Promise<T>, holdUntil: Promise<unknown>, maxAgeMs: number, now = Date.now()): Promise<T> {
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { ts: 0, value: null, inflight: null };
      this.slots.set(key, slot);
    }
    const s = slot;
    if (!s.inflight) {
      s.inflight = start().then(
        (value) => {
          s.value = value;
          s.ts = Date.now();
          s.inflight = null;
          return value;
        },
        (err: unknown) => {
          if (!isTimeout(err)) s.value = null;
          s.inflight = null;
          throw err;
        },
      );
    }
    const prev = s.value != null && now - s.ts <= maxAgeMs ? s.value : null;
    if (prev == null) return s.inflight;
    const fresh = s.inflight.catch((err: unknown) => {
      if (isTimeout(err)) return prev;
      throw err;
    });
    // Settle the read in flight's rejection here too, so one landing after the race is not unhandled.
    fresh.catch(() => undefined);
    return Promise.race([fresh, holdUntil.then(() => prev, () => prev)]);
  }
}
