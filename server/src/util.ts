import type { Venue } from '@options-arb/shared';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Lets pending I/O (venue responses, API requests) run before the next synchronous stretch. */
export const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Simple async token bucket: enforces a minimum interval between calls plus a
 * sliding-window cap. A sliding cap of N per window never exceeds N in any
 * fixed window either. `configure` re-paces it; waiters pick the new pace up.
 */
export class RateLimiter {
  private timestamps: number[] = [];

  constructor(
    private minIntervalMs: number,
    private windowMs: number,
    private maxPerWindow: number,
  ) {}

  configure(minIntervalMs: number, windowMs: number, maxPerWindow: number): void {
    this.minIntervalMs = minIntervalMs;
    this.windowMs = windowMs;
    this.maxPerWindow = maxPerWindow;
  }

  pace(): { minIntervalMs: number; windowMs: number; maxPerWindow: number } {
    return { minIntervalMs: this.minIntervalMs, windowMs: this.windowMs, maxPerWindow: this.maxPerWindow };
  }

  async acquire(): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.timestamps = this.timestamps.filter((t) => now - t < this.windowMs);
      const last = this.timestamps.length > 0 ? this.timestamps[this.timestamps.length - 1] : 0;
      const waitInterval = this.timestamps.length > 0 ? Math.max(0, last + this.minIntervalMs - now) : 0;
      const waitWindow =
        this.timestamps.length >= this.maxPerWindow
          ? Math.max(0, this.timestamps[0] + this.windowMs - now)
          : 0;
      const wait = Math.max(waitInterval, waitWindow);
      if (wait === 0) {
        this.timestamps.push(now);
        return;
      }
      await sleep(wait);
    }
  }
}

export interface Pace {
  minIntervalMs: number;
  windowMs: number;
  maxPerWindow: number;
}

/**
 * Paces at `fast` until the venue answers 429, then at `safe` for `holdMs` (and waits out the
 * venue's Retry-After before the next request). For venues with no published public limit.
 */
export class BackoffLimiter extends RateLimiter {
  private holdUntil = 0;
  private pausedUntil = 0;

  constructor(
    private readonly fast: Pace,
    private readonly safe: Pace,
    private readonly holdMs: number,
  ) {
    super(fast.minIntervalMs, fast.windowMs, fast.maxPerWindow);
  }

  override async acquire(): Promise<void> {
    const now = Date.now();
    if (this.holdUntil !== 0 && now >= this.holdUntil) {
      this.holdUntil = 0;
      this.configure(this.fast.minIntervalMs, this.fast.windowMs, this.fast.maxPerWindow);
    }
    if (now < this.pausedUntil) await sleep(this.pausedUntil - now);
    return super.acquire();
  }

  /** The venue said 429: slow down for `holdMs`, and send nothing until `retryAfterMs` passes. */
  throttled(retryAfterMs = 0): void {
    const now = Date.now();
    const wait = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.min(retryAfterMs, 60_000) : 0;
    this.pausedUntil = Math.max(this.pausedUntil, now + wait);
    this.holdUntil = now + Math.max(this.holdMs, wait);
    this.configure(this.safe.minIntervalMs, this.safe.windowMs, this.safe.maxPerWindow);
  }

  isThrottled(): boolean {
    return this.holdUntil !== 0 && Date.now() < this.holdUntil;
  }
}

/** Health state tracker shared by adapters. */
export class HealthTracker {
  private lastSuccessTs: number | null = null;
  private lastError: string | null = null;

  constructor(
    private readonly venue: Venue,
    private readonly source: string,
    private readonly staleMs: number,
  ) {}

  ok() {
    this.lastSuccessTs = Date.now();
    this.lastError = null;
  }

  fail(err: unknown) {
    this.lastError = err instanceof Error ? err.message : String(err);
  }

  snapshot() {
    const now = Date.now();
    let status: 'ok' | 'stale' | 'error' | 'unknown';
    if (this.lastSuccessTs == null) {
      status = this.lastError != null ? 'error' : 'unknown';
    } else if (now - this.lastSuccessTs > this.staleMs) {
      status = this.lastError != null ? 'error' : 'stale';
    } else {
      status = 'ok';
    }
    return {
      venue: this.venue,
      source: this.source,
      status,
      lastSuccessTs: this.lastSuccessTs,
      lastError: this.lastError,
    };
  }
}

/**
 * Rejects once ms pass. The work itself is not cancelled — its own request
 * deadlines end it — but the caller stops waiting for it.
 */
/** A deadline ran out: named like fetch's own timeout (`AbortSignal.timeout` → DOMException `TimeoutError`). */
export class DeadlineError extends Error {
  override name = 'TimeoutError';
}

/** The work was too slow (a deadline or a fetch timeout), as opposed to answering with an error. */
export function isTimeout(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'TimeoutError';
}

export function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineError(`${what}: no answer within ${ms} ms`)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/** Default per-request deadline for outbound HTTP (headers AND body). */
export const FETCH_TIMEOUT_MS = 8_000;

/**
 * fetch with a hard deadline. Node's default is ~300 s, during which a hung
 * venue call holds the whole cycle (and /api/health still says ok). The
 * signal also bounds the body read, not just the headers.
 */
export function fetchWithTimeout(
  input: string | URL | Request,
  init: RequestInit = {},
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<Response> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  return fetch(input, { ...init, signal });
}

/**
 * A venue's listed underlyings from one listing read, refreshed every `ttlMs` (one read in flight). `has`
 * answers null while nothing has loaded (a failed first read): the caller then reads as if listed. A failed
 * refresh keeps the last list.
 */
export class ListedUnderlyings {
  private set: Set<string> | null = null;
  private ts = 0;
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly load: () => Promise<Iterable<string>>,
    private readonly ttlMs: number,
  ) {}

  async has(symbol: string, now = Date.now()): Promise<boolean | null> {
    if (this.set == null || now - this.ts >= this.ttlMs) {
      this.inflight ??= this.load()
        .then((list) => {
          this.set = new Set(list);
          this.ts = Date.now();
        })
        .catch(() => {
          if (this.set) this.ts = Date.now(); // keep the last list; retry after another ttl
        })
        .finally(() => {
          this.inflight = null;
        });
      await this.inflight;
    }
    return this.set ? this.set.has(symbol) : null;
  }
}
