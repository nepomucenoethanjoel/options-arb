import { describe, expect, it } from 'vitest';
import type { MatchRow, Signal } from '@options-arb/shared';
import { QuietLane } from '../src/quietLane';
import { reuseResult, type UnderlyingResult } from '../src/scheduler';
import { underlyingActive } from '../src/episodes';

const U = ['BTC', 'SPY', 'QQQ', 'NVDA'];
const has = () => true;

describe('QuietLane (row 123)', () => {
  it('a seeded gap from before the start holds the fast lane holdMs past it; a later seed or gap extends it', () => {
    const q = new QuietLane(4, 86_400_000, new Set(), 0);
    q.seed('BTC', 1_000);
    q.seed('BTC', 500); // an older episode does not shorten the hold
    expect(q.quiet(U, 86_000_000)).not.toContain('BTC');
    expect(q.quiet(U, 86_401_001)).toContain('BTC');
    q.observe('BTC', true, 86_401_001);
    expect(q.quiet(U, 86_401_002)).not.toContain('BTC');
  });

  it('off (every ≤ 1): every underlying reads every cycle', () => {
    const q = new QuietLane(1, 60_000, new Set(), 0);
    for (let c = 0; c < 5; c++) expect([...q.plan(U, 1_000, has)]).toEqual(U);
    expect(q.quiet(U, 1_000)).toEqual([]);
  });

  it('reads everything during warm-up and before an underlying has a result', () => {
    const q = new QuietLane(4, 60_000, new Set(), 10_000);
    expect(q.plan(U, 5_000, has).size).toBe(4);
    expect(q.plan(U, 20_000, (u) => u !== 'SPY').has('SPY')).toBe(true);
  });

  it('a quiet underlying reads once every `every` cycles, turns staggered; a gap keeps it in the fast lane', () => {
    const q = new QuietLane(4, 60_000, new Set(), 0);
    q.observe('BTC', true, 0);
    const reads = new Map(U.map((u) => [u, 0]));
    for (let c = 0; c < 8; c++) for (const u of q.plan(U, 1_000, has)) reads.set(u, reads.get(u)! + 1);
    expect(reads.get('BTC')).toBe(8);
    expect(reads.get('SPY')).toBe(2);
    expect(reads.get('QQQ')).toBe(2);
    expect(reads.get('NVDA')).toBe(2);
    expect(q.quiet(U, 1_000)).toEqual(['SPY', 'QQQ', 'NVDA']);
    // Staggered: the three quiet ones never all read on the same cycle.
    const perCycle = Array.from({ length: 4 }, () => q.plan(U, 1_000, has).size - 1);
    expect(Math.max(...perCycle)).toBe(1);
  });

  it('the fast-lane hold runs out holdMs after the last gap; price-alert underlyings always read', () => {
    const q = new QuietLane(4, 60_000, new Set(['NVDA']), 0);
    q.observe('BTC', true, 0);
    q.observe('BTC', false, 30_000); // a quiet read does not shorten the hold
    expect(q.quiet(U, 59_000)).not.toContain('BTC');
    expect(q.quiet(U, 61_000)).toContain('BTC');
    expect(q.quiet(U, 61_000)).not.toContain('NVDA');
    for (let c = 0; c < 4; c++) expect(q.plan(U, 61_000, has).has('NVDA')).toBe(true);
  });
});

function result(quoteTs: number, flags: string[] = []): UnderlyingResult {
  const leg = (ts: number) => ({ quote: { ts } });
  const row = { pairKey: 'SPY-20261231-600-C', legs: { derive: leg(quoteTs), olive: leg(0) } } as unknown as MatchRow;
  const signal = { pairKey: row.pairKey, buyVenue: 'olive', sellVenue: 'derive', flags: [...flags], isOpportunity: true } as unknown as Signal;
  return { underlying: 'SPY', rows: [row], signals: [signal], parity: [], spot: 600, oliveCaveats: [] };
}

describe('reuseResult', () => {
  it('re-runs the stale check against now: a book leg that aged past staleQuoteMs is flagged and not executable', () => {
    const r = reuseResult(result(1_000), 70_000, 60_000);
    expect(r.signals[0]!.flags).toEqual(['stale']);
    expect(r.signals[0]!.isOpportunity).toBe(false);
  });

  it('leaves a result whose book legs are still fresh as it was; an AMM leg never ages', () => {
    const r = reuseResult(result(30_000), 70_000, 60_000);
    expect(r.signals[0]!.flags).toEqual([]);
    expect(r.signals[0]!.isOpportunity).toBe(true);
  });
});

describe('underlyingActive', () => {
  const sig = (o: Partial<Signal>) =>
    ({ pairKey: 'k', buyVenue: 'okx', sellVenue: 'hypercall', netAfterCapitalUsdc: 5, totalNetUsdc: 50, maxExecutableSize: 1, flags: [], ...o }) as unknown as Signal;

  it('a route the episode tracker would record makes the underlying active; none, or only a blocked one, does not', () => {
    expect(underlyingActive([sig({})], [])).toBe(true);
    expect(underlyingActive([sig({ totalNetUsdc: -3, netAfterCapitalUsdc: -1 })], [])).toBe(false);
    expect(underlyingActive([sig({ flags: ['no_book'] })], [])).toBe(false);
    expect(underlyingActive([sig({ flags: ['direction_limited'] })], [])).toBe(false);
  });

  it('a route beyond the alternatives (moreRoutes) or a clean parity gap counts too', () => {
    const neg = { totalNetUsdc: -3, netAfterCapitalUsdc: -1 };
    expect(underlyingActive([sig({ ...neg, moreRoutes: [sig({}) as never] })], [])).toBe(true);
    expect(underlyingActive([], [{ netPerUnitUsdc: 2, flags: [] } as never])).toBe(true);
    expect(underlyingActive([], [{ netPerUnitUsdc: 2, flags: ['stale'] } as never])).toBe(false);
  });
});
