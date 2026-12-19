/**
 * Latest venue read per key (venue × underlying), with at most one read in flight. A cycle that
 * already has a recent result does not wait for a slow venue past `holdUntil` (Derive's read, which
 * the cycle needs anyway): the previous result stands in and the read in flight lands for the next
 * cycle. Quotes keep their own timestamps, so staleness flags and the drawer's quote ages stay true.
 * A failed read never falls back to an older result: the chain is empty, as before.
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
          s.value = null;
          s.inflight = null;
          throw err;
        },
      );
    }
    const fresh = s.inflight;
    const prev = s.value != null && now - s.ts <= maxAgeMs ? s.value : null;
    if (prev == null) return fresh;
    // Settle the read in flight's rejection here too, so one landing after the race is not unhandled.
    fresh.catch(() => undefined);
    return Promise.race([fresh, holdUntil.then(() => prev, () => prev)]);
  }
}
