import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MatchRow, Signal } from '@options-arb/shared';
import { capitalNote, formatIncident, groupIncidents, incidentKind, LastingWatch, loadLastingState, saveLastingState } from '../src/lastingWatch';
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

/** Runs the signal from `from` to `to` every 30 s; returns every run that came due, in order. */
function hold(w: LastingWatch, from: number, to: number, s = sig()): string[] {
  const out: string[] = [];
  for (let t = from; t <= to; t += 30_000) {
    const due = w.observe([s], t);
    out.push(...due.map((r) => `${r.startTs}:${r.recurrence}`));
    w.markAlerted(due.map((r) => r.key), t);
  }
  return out;
}

describe('LastingWatch recurring routes', () => {
  // BTC Jan-8 34000P OKX → Hypercall, 2026-12-16: one maker requoting, 7 notices in ~2 h, runs 104 s – 19 min apart.
  it('a route that comes back within realertMs is listed again, counted, and not re-alerted', () => {
    const w = new LastingWatch({ ...cfg, realertMs: 60 * MIN });
    expect(hold(w, 0, 6 * MIN)).toEqual(['0:1']);
    w.observe([], 6 * MIN + 105_000); // 105 s gap: past joinMs, the run ends
    const second = 6 * MIN + 105_000 + 30_000;
    expect(hold(w, second, second + 6 * MIN)).toEqual([]); // qualified, but inside the window
    const snap = w.snapshot(second + 6 * MIN);
    expect(snap.open[0]).toMatchObject({ startTs: second, recurrence: 2, alerted: true });
    expect(snap.ended[0]).toMatchObject({ startTs: 0, recurrence: 1 });
  });

  it('alerts again once realertMs has passed since the last notice, numbered by recurrence', () => {
    const w = new LastingWatch({ ...cfg, realertMs: 60 * MIN });
    hold(w, 0, 6 * MIN);
    w.observe([], 10 * MIN);
    hold(w, 20 * MIN, 26 * MIN); // second run, suppressed
    w.observe([], 30 * MIN);
    expect(hold(w, 61 * MIN, 67 * MIN)).toEqual([`${61 * MIN}:3`]); // 61 min after the first notice
    const g = groupIncidents([w.snapshot(67 * MIN).open[0]!]);
    expect(formatIncident(g[0]!, 67 * MIN)).toContain('↻ run 3 in 24 h');
  });

  it('counts only the last 24 h', () => {
    const w = new LastingWatch({ ...cfg, realertMs: 60 * MIN });
    hold(w, 0, 6 * MIN);
    w.observe([], 10 * MIN);
    const dayLater = 25 * 60 * MIN;
    expect(hold(w, dayLater, dayLater + 6 * MIN)).toEqual([`${dayLater}:1`]);
  });
});

describe('LastingWatch state file', () => {
  it("a restart keeps the day's runs and the re-alert window", () => {
    const dir = mkdtempSync(join(tmpdir(), 'options-arb-lasting-'));
    const file = join(dir, 'lasting.json');
    try {
      const a = new LastingWatch({ ...cfg, realertMs: 60 * MIN });
      hold(a, 0, 6 * MIN);
      expect(a.dirty).toBe(true);
      saveLastingState(file, a.toJSON(6 * MIN));
      expect(a.dirty).toBe(false);
      a.observe([sig()], 6 * MIN + 30_000);
      expect(a.dirty).toBe(true); // an open qualified run moved on: worth saving

      const b = new LastingWatch({ ...cfg, realertMs: 60 * MIN });
      b.restore(loadLastingState(file)!);
      expect(b.snapshot(6 * MIN).open).toHaveLength(1);
      // Back after a 3-minute restart: the old run ends, the new one counts as the 2nd and stays quiet.
      expect(hold(b, 9 * MIN, 15 * MIN)).toEqual([]);
      const snap = b.snapshot(15 * MIN);
      expect(snap.ended[0]).toMatchObject({ startTs: 0, recurrence: 1 });
      expect(snap.open[0]).toMatchObject({ startTs: 9 * MIN, recurrence: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a missing or corrupt file starts empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'options-arb-lasting-'));
    try {
      expect(loadLastingState(join(dir, 'nope.json'))).toBeNull();
      const bad = join(dir, 'bad.json');
      writeFileSync(bad, '{"v":1,"runs":');
      expect(loadLastingState(bad)).toBeNull();
      writeFileSync(bad, JSON.stringify({ v: 2 }));
      expect(loadLastingState(bad)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  it("each run shows the capital its clip ties up and the APY on it, from the signal or the alternative route", () => {
    const w = new LastingWatch(cfg);
    let due: ReturnType<LastingWatch['observe']> = [];
    const alt = {
      buyVenue: 'deribit' as const, sellVenue: 'gate' as const, ivSpreadVols: 5, entryPriceUsdc: 13400, exitPriceUsdc: 13700,
      netAfterCapitalUsdc: 200, maxExecutableSize: 4, totalNetUsdc: 800, honestTotalNetUsdc: 800, capitalUsdc: 2000, roiApyPct: 45, flags: [],
    };
    const signals = [sig({ capitalUsdc: 1500, alternatives: [alt] })];
    for (let t = 0; t <= 5 * MIN; t += 30_000) due = w.observe(signals, t);
    const byRoute = new Map(due.map((r) => [`${r.buyVenue}>${r.sellVenue}`, r]));
    expect(byRoute.get('okx>gate')).toMatchObject({ capitalPerContractUsdc: 1500, roiApyPct: 60 });
    expect(byRoute.get('deribit>gate')).toMatchObject({ capitalPerContractUsdc: 2000, roiApyPct: 45 });
    const text = groupIncidents(due).map((g) => formatIncident(g, 5 * MIN)).join('\n');
    expect(text).toContain('$245.00/ctr × 18 · $27000 capital · APY 60% · open 5 min');
    expect(text).toContain('$200.00/ctr × 4.00 · $8000 capital · APY 45%');
    expect(capitalNote(null, 18, null)).toBe('');
  });

  it('keeps the order fees, and the size and capital at the peak, for the dashboard to scale to the owner\'s cash', () => {
    const w = new LastingWatch(cfg);
    w.observe([sig({ capitalUsdc: 1500, maxExecutableSize: 18, totalNetUsdc: 245 * 18 - 1 })], 0);
    w.observe([sig({ capitalUsdc: 1600, maxExecutableSize: 20, totalNetUsdc: 245 * 20 - 1 })], MIN);
    w.observe([sig({ capitalUsdc: 1700, maxExecutableSize: 3, totalNetUsdc: 245 * 3 - 1 })], 2 * MIN);
    for (let t = 3; t <= 6; t++) w.observe([sig({ capitalUsdc: 1700, maxExecutableSize: 3, totalNetUsdc: 245 * 3 - 1 })], t * MIN);
    expect(w.snapshot(6 * MIN).open[0]).toMatchObject({
      size: 3, capitalPerContractUsdc: 1700, peakHonestUsdc: 245 * 20 - 1, peakSize: 20, peakCapitalPerContractUsdc: 1600, orderFeesUsdc: 1,
    });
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

describe('LastingWatch faster lanes', () => {
  const maker = (o: Partial<Signal> = {}) => sig({ buyVenue: 'okx', sellVenue: 'hypercall', flags: ['single_maker'], ...o });
  const book = (o: Partial<Signal> = {}) => sig({ buyVenue: 'okx', sellVenue: 'deribit', flags: [], ...o });
  const fast = { ...cfg, makerMinMs: 2 * MIN, instantUsdc: 250 };

  it('an RFQ maker run is due after makerMinMs; a book gap still waits minMs', () => {
    const w = new LastingWatch({ ...fast, instantUsdc: 0 });
    for (let t = 0; t < 2 * MIN; t += 30_000) expect(w.observe([maker({ pairKey: 'M' }), book({ pairKey: 'B' })], t)).toEqual([]);
    expect(w.observe([maker({ pairKey: 'M' }), book({ pairKey: 'B' })], 2 * MIN).map((r) => r.pairKey)).toEqual(['M']);
    for (let t = 2 * MIN + 30_000; t < 5 * MIN; t += 30_000) w.observe([maker({ pairKey: 'M' }), book({ pairKey: 'B' })], t);
    expect(w.observe([maker({ pairKey: 'M' }), book({ pairKey: 'B' })], 5 * MIN).map((r) => r.pairKey)).toEqual(['M', 'B']);
  });

  it('a run peaking at instantUsdc is due on its second cycle, never on its first', () => {
    const w = new LastingWatch(fast);
    expect(w.observe([book({ totalNetUsdc: 400 })], 0)).toEqual([]);
    const due = w.observe([book({ totalNetUsdc: 300 })], 15_000);
    expect(due).toHaveLength(1);
    expect(due[0]!.peakHonestUsdc).toBe(400);
    expect(formatIncident(groupIncidents(due)[0]!, 15_000)).toContain('open 15 s');
  });

  it('below instantUsdc the run waits its normal time; instantUsdc 0 turns the lane off', () => {
    const below = new LastingWatch(fast);
    below.observe([book({ totalNetUsdc: 200 })], 0);
    expect(below.observe([book({ totalNetUsdc: 200 })], 15_000)).toEqual([]);
    const off = new LastingWatch({ ...fast, instantUsdc: 0 });
    off.observe([book({ totalNetUsdc: 5000 })], 0);
    expect(off.observe([book({ totalNetUsdc: 5000 })], 15_000)).toEqual([]);
  });
});
