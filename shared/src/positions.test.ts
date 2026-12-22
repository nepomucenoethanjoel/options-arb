import { describe, expect, it } from 'vitest';
import type { MatchRowLite } from './types';
import { pairHeldLegs, pairValue, parseDeriveMarginWatch, positionAlerts, quoteForLeg, type HeldLeg } from './positions';

// Shape of a live public/margin_watch response (2026-12-22), values made up.
const marginWatch = {
  id: 'x',
  result: {
    subaccount_id: 12345,
    margin_type: 'SM',
    subaccount_value: '7263.85',
    initial_margin: '970.67',
    maintenance_margin: '2737.02',
    positions: [
      { instrument_type: 'option', instrument_name: 'ANT-20261231-135-P', amount: '-121', average_price: '3.8697', average_price_excl_fees: '3.9282', mark_price: '4.3078', index_price: '138.64', unrealized_pnl: '-53.01', initial_margin: '-6371.35', maintenance_margin: '-4604.99', liquidation_price: '98.45' },
      { instrument_type: 'option', instrument_name: 'NVDA-20261223-137-P', amount: '180', average_price: '1.5833', mark_price: '2.4617', index_price: '135.61', unrealized_pnl: '158.10', liquidation_price: null },
      { instrument_type: 'option', instrument_name: 'ETH-20261223-1550-C', amount: '0', average_price: '5', mark_price: '12' },
    ],
    collaterals: [{ asset_name: 'USDC', amount: '7342.00' }],
  },
};

const leg = (venue: HeldLeg['venue'], amount: number, entry: number, extra: Partial<HeldLeg> = {}): HeldLeg => ({
  venue, instrument: 'ANT-20261231-135-P', underlying: 'ANT', kind: 'put', strike: 135, expiryDate: '20261231', amount, entry, ...extra,
});

const row = (pairKey: string, expiryDate: string, venues: MatchRowLite['venues']): MatchRowLite => ({
  pairKey, underlying: 'ANT', expiryTs: 0, expiryDate, strike: 135, kind: 'put', matchType: 'exact_match', venues,
});

describe('parseDeriveMarginWatch', () => {
  it('reads headroom, positions with fee-inclusive averages and liquidation levels, skips zero amounts', () => {
    const a = parseDeriveMarginWatch(marginWatch)!;
    expect(a).toMatchObject({ subaccountId: 12345, marginType: 'SM', value: 7263.85, imHeadroom: 970.67, mmHeadroom: 2737.02 });
    expect(a.positions).toHaveLength(2);
    expect(a.positions[0]).toMatchObject({ underlying: 'ANT', kind: 'put', strike: 135, expiryDate: '20261231', amount: -121, avgPrice: 3.8697, index: 138.64, liquidationPrice: 98.45 });
    expect(a.positions[1].liquidationPrice).toBeNull();
  });

  it('rejects a response without the account totals', () => {
    expect(parseDeriveMarginWatch({ result: { positions: [] } })).toBeNull();
    expect(parseDeriveMarginWatch(null)).toBeNull();
  });
});

describe('pairHeldLegs', () => {
  it('pairs a long with a short of the same contract on another venue; the excess stays unhedged', () => {
    const { pairs, unhedged } = pairHeldLegs([leg('hypercall', 150, 3.27), leg('derive', -121, 3.87)]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ size: 121, long: { venue: 'hypercall', amount: 121 }, short: { venue: 'derive', amount: -121 } });
    expect(unhedged).toEqual([expect.objectContaining({ venue: 'hypercall', amount: 29 })]);
  });

  it('never pairs two legs on one venue, or different contracts', () => {
    const { pairs, unhedged } = pairHeldLegs([leg('derive', 10, 3), leg('derive', -10, 4), leg('hypercall', -5, 4, { strike: 130 })]);
    expect(pairs).toHaveLength(0);
    expect(unhedged).toHaveLength(3);
  });
});

describe('quoteForLeg', () => {
  it("takes the same-date row that carries the leg's venue", () => {
    const rows = [
      row('ANT-20261231T1930-135-P', '2026-12-31', { derive: { iv: 0.7, bid: 4.3, ask: 4.5, mark: 4.4 } }),
      row('ANT-20261231T21-135-P', '2026-12-31', { hypercall: { iv: 0.7, bid: 4.46, ask: 4.8, mark: 4.6 } }),
    ];
    expect(quoteForLeg(rows, leg('hypercall', 1, 0))?.bid).toBe(4.46);
    expect(quoteForLeg(rows, leg('derive', 1, 0))?.bid).toBe(4.3);
    expect(quoteForLeg(rows, leg('derive', 1, 0, { strike: 140 }))).toBeNull();
  });
});

describe('pairValue', () => {
  const [pair] = pairHeldLegs([leg('hypercall', 121, 3.2735), leg('derive', -121, 3.8697)]).pairs;

  it('locked = entry spread × size; close now sells the long at its bid and buys the short at its ask, after fees', () => {
    const v = pairValue(pair, { iv: 0.7, bid: 4.462, ask: 4.808, mark: 4.6, sellEff: 4.462, bidSize: 432 }, { iv: 0.7, bid: 4.34, ask: 4.53, mark: 4.47, buyEff: 4.5715, askSize: 36 });
    expect(v.lockedUsdc).toBeCloseTo((3.8697 - 3.2735) * 121, 6);
    expect(v.closeNowUsdc).toBeCloseTo((4.462 - 3.2735 + 3.8697 - 4.5715) * 121, 6);
    expect(v.captured).toBeCloseTo(v.closeNowUsdc! / v.lockedUsdc, 9);
    expect(v.thinSize).toBe(36);
    expect(v.missing).toEqual([]);
  });

  it('names the venue without a quote and gives no close-now value', () => {
    const v = pairValue(pair, { iv: null, bid: null, ask: null, mark: null, sellEff: null }, { iv: 0.7, bid: 4.34, ask: 4.53, mark: 4.47, buyEff: 4.5715 });
    expect(v.closeNowUsdc).toBeNull();
    expect(v.captured).toBeNull();
    expect(v.missing).toEqual(['hypercall']);
  });
});

describe('positionAlerts', () => {
  const [pair] = pairHeldLegs([leg('hypercall', 100, 3), leg('derive', -100, 4)]).pairs;
  const t = { liqWithin: 0.15, captureAtLeast: 0.9 };

  it('alerts a liquidation level within the threshold and a close that captures enough of the locked edge', () => {
    const value = { lockedUsdc: 100, closeNowUsdc: 92, captured: 0.92, thinSize: null, missing: [] };
    const alerts = positionAlerts([{ pair, value }], [
      { key: 'near', label: 'Derive ANT', spot: 100, level: 88 },
      { key: 'far', label: 'Derive NVDA', spot: 100, level: 70 },
    ], t);
    expect(alerts.map((a) => a.key)).toEqual(['liq|near', `close|${pair.key}`]);
  });

  it('stays quiet below both thresholds', () => {
    const value = { lockedUsdc: 100, closeNowUsdc: 60, captured: 0.6, thinSize: null, missing: [] };
    expect(positionAlerts([{ pair, value }], [{ key: 'far', label: 'x', spot: 100, level: 80 }], t)).toEqual([]);
  });
});
