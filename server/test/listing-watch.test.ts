import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { MatchRow, OptionKind, OptionQuote, Venue } from '@options-arb/shared';
import {
  ListingWatcher,
  diffListings,
  expiryVolGaps,
  formatListingChanges,
  formatVolGap,
  parseListing,
  passesVolGap,
  venuesByExpiry,
  type ListingVenue,
} from '../src/listingWatch';

const fixture = (v: ListingVenue) => JSON.parse(readFileSync(join(__dirname, 'fixtures', `listings-${v}.json`), 'utf8'));

describe('parseListing (live captures 2026-12-09)', () => {
  it('derive: currencies with an options market only', () => {
    const got = parseListing('derive', fixture('derive'));
    expect(got).toEqual(['ADA', 'ANT', 'BTC', 'CC', 'DRV', 'ETH', 'HYPE', 'LIT', 'NVDA', 'PUMP', 'SOL', 'US100', 'US500', 'VVV', 'WTI', 'XAUT', 'XRP', 'ZEC']);
    expect(got).not.toContain('DOGE'); // listed, option: null
  });
  it('hypercall: every underlying in /markets', () => {
    const got = parseListing('hypercall', fixture('hypercall'));
    expect(got).toHaveLength(57);
    expect(got).toEqual(expect.arrayContaining(['ANT', 'AAPL', 'BTC', 'ETH', 'SP500', 'WTI']));
  });
  it('deribit: base currencies, inverse and linear chains merged', () => {
    expect(parseListing('deribit', fixture('deribit'))).toEqual(['AVAX', 'BTC', 'ETH', 'HYPE', 'SOL', 'TRX', 'XRP']);
  });
  it('okx and gate: index names reduced to the base symbol', () => {
    expect(parseListing('okx', fixture('okx'))).toEqual(['BTC', 'ETH', 'HYPE', 'SOL', 'XAU']);
    expect(parseListing('gate', fixture('gate'))).toEqual(['ADA', 'BNB', 'BTC', 'CL', 'DOGE', 'ETH', 'HYPE', 'LTC', 'SOL', 'SUI', 'XAUT', 'XRP']);
  });
  it('throws on a shape change or an empty list (never reads as "everything delisted")', () => {
    expect(() => parseListing('derive', { error: 'x' })).toThrow();
    expect(() => parseListing('okx', { code: '50011', data: [] })).toThrow();
    expect(() => parseListing('hypercall', { data: [] })).toThrow(/empty/);
  });
});

describe('diffListings', () => {
  it('reports new symbols with the other venues listing them; a venue seen for the first time is a baseline', () => {
    const prev = { derive: ['BTC', 'ETH'], hypercall: ['BTC'] };
    const next = { derive: ['BTC', 'ETH', 'ANT'], hypercall: ['BTC', 'ANT'], deribit: ['BTC'] };
    const changes = diffListings(prev, next, ['BTC', 'ant']);
    expect(changes).toEqual([
      { venue: 'derive', underlying: 'ANT', alsoOn: ['hypercall'], tracked: true },
      { venue: 'hypercall', underlying: 'ANT', alsoOn: ['derive'], tracked: true },
    ]);
    expect(formatListingChanges([{ venue: 'hypercall', underlying: 'NEW', alsoOn: ['derive'], tracked: false }])).toBe(
      '🆕 LISTINGS\n• Hypercall now lists NEW options — also on Derive · not tracked — add NEW to UNDERLYINGS to compare',
    );
  });
});

// ANT Dec-18 package as seen 2026-12-07 21:52 UTC (spot 113.35): Derive asks vs Hypercall's single maker's bids.
const NOW = Date.parse('2026-12-07T21:52:00Z');
const EXPIRY = Date.parse('2026-12-18T21:00:00Z');
const ANT: Array<[number, OptionKind, number, number, number]> = [
  // strike, kind, Derive ask, Derive ask size, Hypercall bid
  [130, 'call', 2.76, 101, 6.38],
  [140, 'call', 1.44, 101, 4.19],
  [120, 'put', 11.69, 88, 15.85],
  [110, 'put', 6.24, 88, 10.4],
  [100, 'put', 2.43, 4, 5.13],
];

function quote(venue: Venue, p: Partial<OptionQuote>): OptionQuote {
  return { venue, instrumentId: `${venue}-x`, ts: NOW, bid: null, bidSize: null, ask: null, askSize: null, mark: null, iv: null, ivSource: 'market', indexPrice: 113.35, source: 'test', ...p };
}

function antRows(over: { hypercallFlags?: string[]; derive?: Partial<OptionQuote> } = {}): MatchRow[] {
  return ANT.map(([strike, kind, ask, askSize, bid]) => ({
    pairKey: `ANT-20261218-${strike}-${kind}`,
    underlying: 'ANT',
    expiryTs: EXPIRY,
    expiryDate: '20261218',
    strike,
    kind,
    matchType: 'exact_match',
    legs: {
      derive: { venue: 'derive', instrumentId: 'd', quote: quote('derive', { ask, askSize, bid: ask * 0.9, bidSize: 50, ...over.derive }) },
      hypercall: { venue: 'hypercall', instrumentId: 'h', quote: quote('hypercall', { bid, bidSize: 600, ask: bid * 1.05, askSize: 600, flags: over.hypercallFlags ?? ['single_maker'] }) },
      olive: { venue: 'olive', instrumentId: null, quote: quote('olive', { bid: 99, ask: 0.01 }), note: 'amm_synthetic' },
    },
  })) as MatchRow[];
}

const OPTS = { maxLogMoneyness: 0.25, staleMs: 120_000, exclude: ['olive'] as Venue[] };
const T = { minStrikes: 3, minVolGap: 0.15, minCrossPct: 0.15 };

describe('expiryVolGaps', () => {
  it('flags the ANT package: Hypercall bids above Derive asks across the money, tens of vols apart', () => {
    const gaps = expiryVolGaps(antRows(), NOW, OPTS);
    const g = gaps.find((x) => x.buyVenue === 'derive' && x.sellVenue === 'hypercall')!;
    expect(g.crossing).toBe(5);
    expect(g.compared).toBe(5);
    expect(g.medianVolGap).toBeGreaterThan(0.4);
    expect(g.medianCrossPct).toBeCloseTo((5.13 - 2.43) / 2.43, 6); // crosses 131%, 191%, 36%, 67%, 111% → median is the 100P's
    expect(g.sumCrossUsd).toBeCloseTo(3.62 + 2.75 + 4.16 + 4.16 + 2.7, 6);
    expect(g.minSize).toBe(4);
    expect(g.flags).toEqual(['single_maker']);
    expect(passesVolGap(g, T)).toBe(true);
    // The reverse direction never crosses; the synthesized Olive leg is not a listing.
    expect(gaps.some((x) => x.buyVenue === 'hypercall' || x.buyVenue === 'olive' || x.sellVenue === 'olive')).toBe(false);
    expect(formatVolGap(g)).toMatch(/^📐 VOL GAP — ANT 2026-12-18 21:00 UTC: buy Derive \/ sell Hypercall\n5\/5 near-money strikes cross/);
  });

  it('ignores stale quotes, offset legs, far strikes and quotes that are not comparable', () => {
    expect(expiryVolGaps(antRows({ derive: { ts: NOW - 300_000 } }), NOW, OPTS)).toEqual([]);
    expect(expiryVolGaps(antRows({ hypercallFlags: ['wrapper_basis'] }), NOW, OPTS)).toEqual([]);
    const offset = antRows().map((r) => ({ ...r, legs: { ...r.legs, hypercall: { ...r.legs.hypercall!, strikeOffset: 2.5 } } }));
    expect(expiryVolGaps(offset, NOW, OPTS)).toEqual([]);
    const near = expiryVolGaps(antRows(), NOW, { ...OPTS, maxLogMoneyness: 0.1 })[0]!;
    expect(near.compared).toBe(2); // |ln(K/113.35)| ≤ 0.10: 120 (0.057) and 110 (−0.030); 100 (−0.125), 130, 140 are out
  });

  it('a small gap does not pass the thresholds', () => {
    const tight = antRows().map((r) => {
      const ask = r.legs.derive!.quote!.ask!;
      return { ...r, legs: { ...r.legs, hypercall: { ...r.legs.hypercall!, quote: { ...r.legs.hypercall!.quote!, bid: ask * 1.03 } } } };
    });
    const g = expiryVolGaps(tight, NOW, OPTS)[0]!;
    expect(g.crossing).toBe(5);
    expect(passesVolGap(g, T)).toBe(false);
  });

  it('venuesByExpiry counts exact listed legs only', () => {
    expect([...venuesByExpiry(antRows()).get(`ANT|${EXPIRY}`)!].sort()).toEqual(['derive', 'hypercall']);
  });
});

function watcher(notify: (t: string) => Promise<boolean>, extra: Partial<ConstructorParameters<typeof ListingWatcher>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'listing-watch-'));
  return {
    stateFile: join(dir, 'state.json'),
    w: new ListingWatcher({
      stateFile: join(dir, 'state.json'),
      venues: ['derive', 'hypercall'],
      tracked: ['ANT'],
      listingIntervalMs: 60_000,
      sustainCycles: 2,
      cooldownMs: 3_600_000,
      maxLogMoneyness: 0.25,
      ...T,
      notify,
      ...extra,
    }),
  };
}

describe('ListingWatcher.observeCycle', () => {
  it('first cycle is a baseline; a second venue on a known expiry is announced; a sustained gap alerts once per cooldown', async () => {
    const notify = vi.fn(async () => true);
    const { w, stateFile } = watcher(notify);
    const deriveOnly = antRows().map((r) => ({ ...r, legs: { derive: r.legs.derive } })) as MatchRow[];
    expect(await w.observeCycle(deriveOnly, NOW, 120_000)).toEqual([]);
    expect(existsSync(stateFile)).toBe(true);

    const sent1 = await w.observeCycle(antRows(), NOW + 15_000, 120_000);
    expect(sent1).toHaveLength(1);
    expect(sent1[0]).toMatch(/^📅 EXPIRY — ANT 2026-12-18 21:00 UTC now listed on Derive \+ Hypercall \(new: Hypercall\) · widest cross: buy Derive \/ sell Hypercall, \d+ vols on 5 strikes$/);

    const sent2 = await w.observeCycle(antRows(), NOW + 30_000, 120_000); // 2nd passing cycle → vol-gap notice
    expect(sent2).toHaveLength(1);
    expect(sent2[0]).toMatch(/^📐 VOL GAP — ANT/);
    expect(await w.observeCycle(antRows(), NOW + 45_000, 120_000)).toEqual([]); // cooldown
    expect(w.snapshot().gaps[0]!.underlying).toBe('ANT');
  });

  it('an undelivered notice is retried next cycle; a restart keeps the expiry snapshot', async () => {
    let up = false;
    const notify = vi.fn(async () => up);
    const { w, stateFile } = watcher(notify, { sustainCycles: 99 });
    const deriveOnly = antRows().map((r) => ({ ...r, legs: { derive: r.legs.derive } })) as MatchRow[];
    await w.observeCycle(deriveOnly, NOW, 120_000);
    expect(await w.observeCycle(antRows(), NOW + 1, 120_000)).toEqual([]);
    up = true;
    expect(await w.observeCycle(antRows(), NOW + 2, 120_000)).toHaveLength(1);
    const again = new ListingWatcher({ ...(w as unknown as { opts: ConstructorParameters<typeof ListingWatcher>[0] }).opts, stateFile });
    expect(await again.observeCycle(antRows(), NOW + 3, 120_000)).toEqual([]);
  });
});

describe('ListingWatcher.pollListings', () => {
  it('baseline, then new listings; a failing venue keeps its stored list and raises nothing', async () => {
    let listing: Record<string, unknown> = { derive: fixture('derive'), hypercall: fixture('hypercall') };
    const notify = vi.fn(async () => true);
    const { w } = watcher(notify, { fetchJson: async (v) => { const b = listing[v]; if (b instanceof Error) throw b; return b; } });
    expect(await w.pollListings()).toEqual([]);
    const hc = fixture('hypercall');
    hc.data.push({ underlying: 'NEWCO', expiry: 0, index_price: '1', instruments: [] }, { underlying: 'ZEC', expiry: 0, index_price: '1', instruments: [] });
    listing = { derive: new Error('HTTP 503'), hypercall: hc };
    const changes = await w.pollListings();
    expect(changes.map((c) => [c.underlying, c.alsoOn, c.tracked])).toEqual([['NEWCO', [], false], ['ZEC', ['derive'], false]]);
    expect(w.snapshot().listingErrors.derive).toBe('HTTP 503');
    expect(w.snapshot().listings.derive).toContain('ANT');
    expect(notify).toHaveBeenCalledOnce();
    expect(await w.pollListings()).toEqual([]);
  });
});
