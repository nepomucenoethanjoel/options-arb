import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MatchRow, Signal } from '@options-arb/shared';
import { capitalNote, closingRiskNote, eventKey, formatIncident, groupIncidents, incidentKind, LastingWatch, loadLastingState, saveLastingState } from '../src/lastingWatch';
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

describe('closing-price risk in notices (row 130)', () => {
  it('names the risk on the clip, and says when it exceeds the profit', () => {
    expect(closingRiskNote(0.26, 65, 8.44)).toBe(' · closing-price risk ±$17 (more than the profit)');
    expect(closingRiskNote(0.26, 65, 40)).toBe(' · closing-price risk ±$17');
    expect(closingRiskNote(0.01, 65, 40)).toBe(''); // under $1
    expect(closingRiskNote(null, 65, 40)).toBe('');
    expect(closingRiskNote(0.26, null, 40)).toBe('');
  });

  it('a run carries it from its signal or alternative, and the notice prints it; crypto pairs on one window do not', () => {
    const ant = { underlying: 'ANT', pairKey: 'ANT-20261231T21-150-P', settlementBasisUsdc: 0.26, maxExecutableSize: 65, totalNetUsdc: 30, netAfterCapitalUsdc: 0.46, capitalUsdc: 60, flags: ['single_maker'] };
    const w = new LastingWatch({ ...cfg, makerMinMs: 0 });
    w.observe([sig({ ...ant, buyVenue: 'hypercall', sellVenue: 'derive' })], 0);
    const [r] = w.observe([sig({ ...ant, buyVenue: 'hypercall', sellVenue: 'derive', settlementBasisUsdc: 0.3 })], 30_000);
    expect(r!.closingRiskUsdc).toBe(0.3);
    expect(formatIncident(groupIncidents([r!])[0]!, 60_000)).toContain('closing-price risk ±$20');

    const alt = { buyVenue: 'hypercall' as const, sellVenue: 'derive' as const, ivSpreadVols: 0, entryPriceUsdc: 1, exitPriceUsdc: 2, netAfterCapitalUsdc: 0.46, maxExecutableSize: 65, totalNetUsdc: 30, honestTotalNetUsdc: 30, settlementBasisUsdc: 0.2, flags: ['single_maker'] };
    const w2 = new LastingWatch({ ...cfg, makerMinMs: 0 });
    w2.observe([sig({ ...ant, buyVenue: 'derive', sellVenue: 'hypercall', totalNetUsdc: -100, alternatives: [alt] })], 0);
    expect(w2.snapshot(0).open.map((x) => [x.sellVenue, x.closingRiskUsdc])).toEqual([['derive', 0.2]]);

    const w3 = new LastingWatch({ ...cfg, minMs: 0 });
    const [btc] = w3.observe([sig({ buyVenue: 'okx', sellVenue: 'hypercall', settlementBasisUsdc: 47, flags: ['single_maker'] })], 0);
    expect(btc!.closingRiskUsdc).toBeNull();
    expect(formatIncident(groupIncidents([btc!])[0]!, 60_000)).not.toContain('closing-price');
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
  it('one incident per event, largest first when the capital is unknown', () => {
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
    expect(text).toContain('⏳ LASTING GAP — BTC · buy OKX → sell Gate');
    expect(text).toContain('BTC-20261218-64000-P');
    expect(text).toContain('open 5 min');
    expect(text).toContain("why: a leg's venue index is >0.5% off");
  });

  it("each run shows the capital its clip ties up and the return on it, from the signal or the alternative route", () => {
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
    expect(text).toContain('$4,410 on $27,000 (16.3%) = $162 per $1,000 · open 5 min');
    expect(text).toContain('$800 on $8,000 (10.0%) = $100 per $1,000 · open 5 min');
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

describe('LastingWatch ranked by return (row 110)', () => {
  const ranked = { ...cfg, makerMinMs: 2 * MIN, instantUsdc: 250, realertMs: 60 * MIN, minPer1000Usdc: 2.5, minNowUsdc: 10 };
  /** A clip worth `total` tying up `capital`, ten contracts. */
  const clip = (pairKey: string, total: number, capital: number, o: Partial<Signal> = {}) =>
    sig({ pairKey, underlying: pairKey.split('-')[0]!, buyVenue: 'okx', sellVenue: 'hypercall', flags: ['single_maker'], maxExecutableSize: 10, totalNetUsdc: total, netAfterCapitalUsdc: total / 10, capitalUsdc: capital / 10, ...o });
  const run = (w: LastingWatch, from: number, to: number, signals: Signal[], post = true) => {
    const out: string[][] = [];
    for (let t = from; t <= to; t += 30_000) {
      const due = w.observe(signals, t);
      for (const g of groupIncidents(due)) {
        out.push(g.runs.map((r) => r.pairKey));
        if (post) w.markAlerted(g.runs.map((r) => r.key), t);
      }
    }
    return out;
  };
  // Box, 2026-12-23..25: a big BTC maker gap at 0.11% on capital, a small ZEC one at 1.9%.
  const btc = clip('BTC-20261226-50000-C', 52, 47_000);
  const zec = clip('ZEC-20261225-900-C', 17, 884, { buyVenue: 'coincall', sellVenue: 'derive', flags: ['price_distortion'] });

  it('a big total on a thin return is listed and not posted; a small one that pays is both', () => {
    const w = new LastingWatch(ranked);
    expect(run(w, 0, 6 * MIN, [btc, zec])).toEqual([['ZEC-20261225-900-C']]);
    expect(w.snapshot(6 * MIN).open.map((r) => r.pairKey).sort()).toEqual(['BTC-20261226-50000-C', 'ZEC-20261225-900-C']);
  });

  it('minPer1000Usdc 0: the peak total alone decides', () => {
    const w = new LastingWatch({ ...ranked, minPer1000Usdc: 0 });
    expect(run(w, 0, 6 * MIN, [btc, zec])).toEqual([['BTC-20261226-50000-C']]);
    expect(w.snapshot(6 * MIN).open).toHaveLength(1);
  });

  it('a small gap under minNowUsdc is neither listed nor posted, whatever it returns', () => {
    const w = new LastingWatch(ranked);
    expect(run(w, 0, 6 * MIN, [clip('ZEC-20261225-900-C', 9, 100)])).toEqual([]);
    expect(w.snapshot(6 * MIN).open).toEqual([]);
  });

  it('a gap that has faded since its peak waits, and posts if it recovers', () => {
    const w = new LastingWatch(ranked);
    const at = (total: number) => clip('ETH-20261226-1590-C', total, 2_560);
    w.observe([at(41)], 0);
    expect(run(w, 30_000, 5 * MIN, [at(0.17)])).toEqual([]);
    expect(w.snapshot(5 * MIN).open).toHaveLength(1);
    expect(run(w, 5 * MIN + 30_000, 6 * MIN, [at(30)])).toEqual([['ETH-20261226-1590-C']]);
  });

  it('unknown capital is judged on its total, not dropped', () => {
    const w = new LastingWatch(ranked);
    expect(run(w, 0, 3 * MIN, [clip('ANT-20270115-100-P', 40, 1_000, { capitalUsdc: null })])).toEqual([['ANT-20270115-100-P']]);
  });

  it('an event is one maker off in one direction, whatever the strike or hedge venue; else the venue pair', () => {
    const k = (buyVenue: 'okx' | 'derive' | 'olive' | 'hypercall', sellVenue: 'hypercall' | 'derive' | 'gate') => eventKey({ underlying: 'BTC', buyVenue, sellVenue });
    expect(new Set([k('okx', 'hypercall'), k('derive', 'hypercall'), k('olive', 'hypercall')]).size).toBe(1);
    expect(k('hypercall', 'derive')).not.toBe(k('derive', 'hypercall'));
    expect(k('olive', 'derive')).toBe(k('olive', 'gate'));
    expect(k('okx', 'gate')).not.toBe(k('okx', 'derive'));
  });

  it('several strikes and hedge venues of one event are one notice, ranked by pay per $1,000', () => {
    const w = new LastingWatch(ranked);
    const alt = {
      buyVenue: 'derive' as const, sellVenue: 'hypercall' as const, ivSpreadVols: 5, entryPriceUsdc: 1, exitPriceUsdc: 2, netAfterCapitalUsdc: 3,
      maxExecutableSize: 10, totalNetUsdc: 30, honestTotalNetUsdc: 30, capitalUsdc: 250, roiApyPct: 45, flags: ['single_maker'],
    };
    const expiryTs = 2 * MIN + 36 * 3600_000;
    const signals = [clip('NVDA-1', 60, 4_000, { expiryTs, alternatives: [alt] }), clip('NVDA-2', 27, 1_000), clip('NVDA-3', 90, 30_000), clip('NVDA-4', 50, 5_000)];
    let due: ReturnType<LastingWatch['observe']> = [];
    for (let t = 0; t <= 2 * MIN; t += 30_000) due = w.observe(signals, t);
    const groups = groupIncidents(due);
    expect(groups).toHaveLength(1);
    expect(formatIncident(groups[0]!, 2 * MIN).split('\n')).toEqual([
      '⏳ LASTING GAP — NVDA · sell to Hypercall',
      '• NVDA-2 · OKX → Hypercall: $27 on $1,000 (2.7%) · open 2 min',
      '• NVDA-1 · OKX → Hypercall: $60 on $4,000 (1.5%) = $15 per $1,000 · open 2 min · expires in 1.5 d',
      '• NVDA-4 · OKX → Hypercall: $50 on $5,000 (1.0%) = $10 per $1,000 · open 2 min',
      '+ 1 more contracts',
      "why: one RFQ maker's quote — check it live, makers reprice after fills",
    ]);
  });

  it('a later strike of a posted event waits out the window, unless it pays twice the best one sent', () => {
    const w = new LastingWatch(ranked);
    const first = clip('NVDA-1', 40, 4_000); // $10 per $1,000
    const later = clip('NVDA-2', 60, 4_000); // $15
    const better = clip('NVDA-3', 80, 4_000); // $20
    expect(run(w, 0, 3 * MIN, [first])).toEqual([['NVDA-1']]);
    expect(run(w, 3 * MIN + 30_000, 10 * MIN, [first, later])).toEqual([]);
    expect(run(w, 10 * MIN + 30_000, 20 * MIN, [first, later, better])).toEqual([['NVDA-3']]);
    // Another direction is another event.
    expect(run(w, 20 * MIN + 30_000, 24 * MIN, [first, later, better, clip('NVDA-9', 40, 4_000, { buyVenue: 'hypercall', sellVenue: 'derive' })])).toEqual([['NVDA-9']]);
    // An hour after the last notice the strike still open posts; the ones already sent do not.
    expect(run(w, 24 * MIN + 30_000, 80 * MIN, [first, later, better])).toEqual([['NVDA-2']]);
  });

  it('a route that comes back inside its window posts only at twice the pay', () => {
    const w = new LastingWatch(ranked);
    run(w, 0, 3 * MIN, [clip('NVDA-1', 40, 4_000)]);
    w.observe([], 6 * MIN);
    expect(run(w, 7 * MIN, 12 * MIN, [clip('NVDA-1', 60, 4_000)])).toEqual([]);
    expect(run(w, 12 * MIN + 30_000, 14 * MIN, [clip('NVDA-1', 90, 4_000)])).toEqual([['NVDA-1']]);
  });

  it('the event window survives a restart, and a state file from before events loads', () => {
    const a = new LastingWatch(ranked);
    run(a, 0, 3 * MIN, [clip('NVDA-1', 40, 4_000)]);
    const saved = JSON.parse(JSON.stringify(a.toJSON(3 * MIN)));
    const later = [clip('NVDA-2', 60, 4_000)];
    const b = new LastingWatch(ranked);
    b.restore(saved);
    expect(run(b, 4 * MIN, 8 * MIN, later)).toEqual([]);
    delete saved.events;
    for (const r of saved.runs) for (const k of ['expiryTs', 'bestPer1000Usdc']) delete r[k];
    const old = new LastingWatch(ranked);
    old.restore(saved);
    expect(old.snapshot(3 * MIN).open).toHaveLength(1);
    expect(run(old, 4 * MIN, 8 * MIN, later)).toEqual([['NVDA-2']]);
  });
});
