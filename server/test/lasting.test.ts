import { describe, expect, it } from 'vitest';
import type { MatchRow, Signal } from '@options-arb/shared';
import { formatIncident, groupIncidents, incidentKind, LastingWatch } from '../src/lastingWatch';
import { indexDrifted } from '../src/signals/engine';

function sig(overrides: Partial<Signal> = {}): Signal {
  return {
    pairKey: 'BTC-20261218-61000-P', underlying: 'BTC', expiryDate: '20261218', expiryTs: 0,
    strike: 61000, kind: 'put', ivSpreadVols: 6, ivSpreadBps: 900,
    entryPriceUsdc: 13396, exitPriceUsdc: 13720, edgeUsdc: 324, netEdgeUsdc: 280,
    netAfterCapitalUsdc: 245, costsUsdc: 45, capitalCostUsdc: 30,
    maxExecutableSize: 18, totalNetUsdc: 4410, roiApyPct: 60,
    expectedEntryUsdc: null, expectedNetAfterCapitalUsdc: null, expectedTotalNetUsdc: null,
    settlementBasisUsdc: 1, syntheticCrossCheckUsdc: null, crossCheckDeviationUsdc: null,
    bookVsMarkUsdc: null, score: 1, isOpportunity: true, isProfitable: true,
    buyVenue: 'okx', sellVenue: 'gate', flags: ['settlement_asset_mismatch', 'index_drift'], ts: 0,
    ...overrides,
  };
}

const MIN = 60_000;
const cfg = { minMs: 5 * MIN, minUsdc: 25, joinMs: 90_000 };

describe('incidentKind (row 110)', () => {
  it('index drift first, then Olive, then a maker quote, then a book off its mark', () => {
    expect(incidentKind({ buyVenue: 'olive', sellVenue: 'gate', flags: ['index_drift', 'single_maker'] })).toBe('index_drift');
    expect(incidentKind({ buyVenue: 'olive', sellVenue: 'derive', flags: ['single_maker'] })).toBe('olive_iv');
    expect(incidentKind({ buyVenue: 'derive', sellVenue: 'hypercall', flags: ['single_maker', 'price_distortion'] })).toBe('maker_quote');
    expect(incidentKind({ buyVenue: 'okx', sellVenue: 'derive', flags: ['price_distortion'] })).toBe('book_outlier');
    expect(incidentKind({ buyVenue: 'okx', sellVenue: 'deribit', flags: ['settlement_asset_mismatch'] })).toBe('book_gap');
  });
});

describe('LastingWatch', () => {
  it('a gap open for the minimum time at the minimum peak is due once', () => {
    const w = new LastingWatch(cfg);
    for (let t = 0; t < 5 * MIN; t += 30_000) expect(w.observe([sig()], t)).toEqual([]);
    const due = w.observe([sig()], 5 * MIN);
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ pairKey: 'BTC-20261218-61000-P', buyVenue: 'okx', sellVenue: 'gate', kind: 'index_drift', startTs: 0 });
    w.markAlerted(due.map((r) => r.key));
    expect(w.observe([sig()], 5 * MIN + 30_000)).toEqual([]);
    expect(w.snapshot(5 * MIN + 30_000).open).toHaveLength(1);
  });

  it('short absences join one run; a long one ends it and the next sighting starts over', () => {
    const w = new LastingWatch(cfg);
    w.observe([sig()], 0);
    w.observe([], 30_000);
    w.observe([], 60_000);
    w.observe([sig()], 90_000); // 90 s since last seen: joined
    for (let t = 120_000; t <= 6 * MIN; t += 30_000) w.observe([sig()], t);
    expect(w.snapshot(6 * MIN).open[0]?.startTs).toBe(0);
    w.observe([], 6 * MIN + 120_000); // > joinMs: ended, and it had qualified
    const snap = w.snapshot(6 * MIN + 120_000);
    expect(snap.open).toHaveLength(0);
    expect(snap.ended).toHaveLength(1);
    expect(snap.ended[0]!.endedTs).toBe(6 * MIN);
    w.observe([sig()], 7 * MIN);
    expect(w.observe([sig()], 7 * MIN + 30_000)).toEqual([]);
  });

  it('flashes, small peaks and headline-blocked pairs never qualify', () => {
    const w = new LastingWatch(cfg);
    for (let t = 0; t <= 10 * MIN; t += 30_000) {
      const due = w.observe([sig({ pairKey: 'A', totalNetUsdc: 10, netAfterCapitalUsdc: 1 }), sig({ pairKey: 'B', flags: ['indicative_quote'] }), sig({ pairKey: 'C', flags: ['direction_limited'] })], t);
      expect(due).toEqual([]);
    }
    expect(w.snapshot(10 * MIN).open).toEqual([]);
  });

  it('routes beyond the alternatives are runs too (row 111)', () => {
    const w = new LastingWatch(cfg);
    const fifth = { buyVenue: 'aevo' as const, sellVenue: 'gate' as const, ivSpreadVols: 5, entryPriceUsdc: 13400, exitPriceUsdc: 13720, netAfterCapitalUsdc: 200, maxExecutableSize: 3, totalNetUsdc: 600, honestTotalNetUsdc: 600, flags: [] };
    const more = new Map([['BTC-20261218-61000-P', [fifth]]]);
    let due: ReturnType<LastingWatch['observe']> = [];
    for (let t = 0; t <= 5 * MIN; t += 30_000) due = w.observe([sig({ flags: [] })], t, more);
    expect(due.map((r) => `${r.buyVenue}->${r.sellVenue}:${r.kind}`).sort()).toEqual(['aevo->gate:book_gap', 'okx->gate:book_gap']);
  });

  it('alternatives are runs of their own', () => {
    const w = new LastingWatch(cfg);
    const alt = { buyVenue: 'deribit' as const, sellVenue: 'gate' as const, ivSpreadVols: 5, entryPriceUsdc: 13400, exitPriceUsdc: 13720, netAfterCapitalUsdc: 200, maxExecutableSize: 18, totalNetUsdc: 3600, honestTotalNetUsdc: 3600, flags: ['index_drift'] };
    let due: ReturnType<LastingWatch['observe']> = [];
    for (let t = 0; t <= 5 * MIN; t += 30_000) due = w.observe([sig({ alternatives: [alt] })], t);
    expect(due.map((r) => `${r.buyVenue}->${r.sellVenue}`).sort()).toEqual(['deribit->gate', 'okx->gate']);
  });
});

describe('groupIncidents / formatIncident', () => {
  it('one incident per cause × underlying × route, best peak first', () => {
    const w = new LastingWatch(cfg);
    let due: ReturnType<LastingWatch['observe']> = [];
    const signals = [
      sig(),
      sig({ pairKey: 'BTC-20261218-64000-P', totalNetUsdc: 5000 }),
      sig({ pairKey: 'NVDA-20261216T21-128-P', underlying: 'NVDA', buyVenue: 'derive', sellVenue: 'hypercall', flags: ['single_maker'], totalNetUsdc: 300, netAfterCapitalUsdc: 0.6 }),
    ];
    for (let t = 0; t <= 5 * MIN; t += 30_000) due = w.observe(signals, t);
    const groups = groupIncidents(due);
    expect(groups.map((g) => `${g.kind}|${g.underlying}|${g.runs.length}`)).toEqual(['index_drift|BTC|2', 'maker_quote|NVDA|1']);
    expect(groups[0]!.runs[0]!.pairKey).toBe('BTC-20261218-64000-P');
    const text = formatIncident(groups[0]!, 5 * MIN);
    expect(text).toContain('⏳ LASTING GAP — index drift · BTC · buy okx → sell gate');
    expect(text).toContain('BTC-20261218-64000-P');
    expect(text).toContain('open 5 min');
  });
});

describe('indexDrifted (row 110)', () => {
  const q = (indexPrice: number) => ({ quote: { indexPrice } }) as unknown as MatchRow['legs'][keyof MatchRow['legs']];
  const row = (legs: Record<string, number>) => ({ legs: Object.fromEntries(Object.entries(legs).map(([v, i]) => [v, q(i)])) }) as unknown as MatchRow;
  it("flags the venue >0.5% off the median of the others (Gate's options index, 2026-12-14)", () => {
    const r = row({ okx: 47_674.8, deribit: 47_680.7, gate: 47_224.6, paradex: 47_679 });
    expect(indexDrifted(r, 'gate')).toBe(true);
    expect(indexDrifted(r, 'okx')).toBe(false);
  });
  it("ignores Coincall: its index is the expiry's forward", () => {
    const r = row({ okx: 45_433, deribit: 45_433, paradex: 45_434, coincall: 46_674.5 });
    expect(indexDrifted(r, 'coincall')).toBe(false);
    expect(indexDrifted(r, 'okx')).toBe(false);
  });
  it('needs three venues and ignores Olive (wrapper legs price off token units)', () => {
    expect(indexDrifted(row({ okx: 100, gate: 99 }), 'gate')).toBe(false);
    expect(indexDrifted(row({ okx: 100, deribit: 100, olive: 90 }), 'olive')).toBe(false);
    expect(indexDrifted(row({ okx: 100, deribit: 100, olive: 90, gate: 100 }), 'gate')).toBe(false);
  });
});
