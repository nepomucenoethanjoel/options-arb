/**
 * Slow lane for quiet underlyings (row 123). On the VPS (2 shared vCPUs, ~80% busy) every underlying is
 * read and priced each cycle, and the cycle waits for all of them. Over 2026-12-16…23, 21 of the 33 tracked
 * underlyings showed no gap of any tier, yet each took venue reads (Derive's shared rate budget among them)
 * and CPU every cycle. A quiet underlying is now read fully every `every`-th cycle, its turns staggered;
 * other cycles reuse its last result. Any gap (an episode tier, `underlyingActive`) keeps it in the fast lane
 * for `holdMs`; underlyings with price alerts, and every underlying during the first `warmupMs`, always read.
 * The hold is a day, seeded at start from the stored episodes (`seed`): a 30-min hold put BTC, NVDA and ANT
 * in the slow lane within the hour of the first deploy (2026-12-23 11:10 UTC), in a quiet daytime spell —
 * BTC's last gap 10:24, ETH's 10:01, only ZEC open — so their next flash would have shown a minute late.
 */
export class QuietLane {
  private cycle = 0;
  private readonly hotUntil = new Map<string, number>();
  private readonly lastRead = new Map<string, number>();

  constructor(
    private readonly every: number,
    private readonly holdMs: number,
    private readonly alwaysRead: ReadonlySet<string>,
    private readonly warmUntil: number,
  ) {}

  get enabled(): boolean {
    return this.every > 1;
  }

  /** The underlyings to read fully this cycle; the rest reuse their last result (`hasResult`). */
  plan(underlyings: readonly string[], now: number, hasResult: (u: string) => boolean): Set<string> {
    this.cycle++;
    const read = new Set<string>();
    underlyings.forEach((u, i) => {
      if (!this.enabled || now < this.warmUntil || this.alwaysRead.has(u) || !hasResult(u)) read.add(u);
      else if ((this.hotUntil.get(u) ?? -Infinity) > now) read.add(u);
      else if ((this.cycle + i) % this.every === 0) read.add(u);
    });
    for (const u of read) this.lastRead.set(u, now);
    return read;
  }

  /** A gap seen before this process started (stored episodes): the hold runs from it. */
  seed(underlying: string, lastActiveTs: number): void {
    const until = lastActiveTs + this.holdMs;
    if (until > (this.hotUntil.get(underlying) ?? -Infinity)) this.hotUntil.set(underlying, until);
  }

  /** After a full read: a gap keeps the underlying in the fast lane for `holdMs`. */
  observe(underlying: string, active: boolean, now: number): void {
    if (active) this.seed(underlying, now);
  }

  /** Underlyings currently in the slow lane — /api/health `runtime.quietUnderlyings`. */
  quiet(underlyings: readonly string[], now: number): string[] {
    if (!this.enabled || now < this.warmUntil) return [];
    return underlyings.filter((u) => !this.alwaysRead.has(u) && (this.hotUntil.get(u) ?? -Infinity) <= now);
  }

  /** When the underlying was last read fully (ms), or undefined. */
  lastReadAt(underlying: string): number | undefined {
    return this.lastRead.get(underlying);
  }
}
