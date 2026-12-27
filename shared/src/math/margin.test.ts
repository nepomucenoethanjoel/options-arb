import { describe, expect, it } from 'vitest';
import { normCdf } from './bs';
import { capitalDragUsd, contractsForSigmas, hypercallShortMargin, markValue, planHedgedShort, standardShortMaintenanceMargin } from './margin';

const tau = 3.21 / 365;

describe('Hypercall margin vs the owner ticket (row 108)', () => {
  it('NVDA-20261216-128-C, 200 short at mark IV 64%: IM $3,480.47, MM $2,958.40 for 200', () => {
    const m = hypercallShortMargin({ spot: 128.01, strike: 128, kind: 'call', tauYears: tau, vol: 0.64 });
    expect(200 * m.imUsd).toBeCloseTo(3480.47, -1);
    expect(200 * m.mmUsd).toBeCloseTo(2958.4, -1);
  });
});

describe('Derive standard maintenance (docs example 2: 2 × ETH 2400-P, spot 2000, mark 430 → −$1220)', () => {
  it('takes the smaller of the strike and spot legs', () => {
    expect(2 * standardShortMaintenanceMargin('ETH', 'put', 2000, 2400, 430)).toBeCloseTo(1220, 6);
  });
});

describe('planHedgedShort', () => {
  const base = {
    sellVenue: 'hypercall' as const, underlying: 'NVDA', kind: 'put' as const, spot: 127.97, strike: 128, tauYears: tau, vol: 0.641,
    sellPrice: 3.5875, hedgePrice: 3.24, feesPerContract: 0.038, contracts: 600, capital: 23_000,
  };
  it('sizes on initial margin net of the sale credit plus the hedge', () => {
    const p = planHedgedShort(base)!;
    const mark = markValue('put', 127.97, 128, tau, 0.641);
    expect(p.capitalPerContract).toBeCloseTo(p.imPerContract - (3.5875 - mark) + 3.24 + 0.038, 9);
    expect(p.maxContracts).toBe(Math.floor(23_000 / p.capitalPerContract));
    expect(p.shortVenueDeposit).toBeCloseTo(23_000 - 600 * 3.278, 6);
    expect(p.edgePerContract).toBeCloseTo(0.3095, 9);
  });
  it('takes the settlement-level gap off the edge only, not the capital (row 129)', () => {
    const p = planHedgedShort({ ...base, levelGapPerContract: 0.1 })!;
    expect(p.edgePerContract).toBeCloseTo(0.2095, 9);
    expect(p.capitalPerContract).toBeCloseTo(planHedgedShort(base)!.capitalPerContract, 12);
  });
  it('a short put liquidates on a fall: at the level, equity = maintenance', () => {
    const p = planHedgedShort(base)!;
    expect('spot' in p.liquidationNow).toBe(true);
    const s = (p.liquidationNow as { spot: number }).spot;
    expect(s).toBeGreaterThan(95);
    expect(s).toBeLessThan(110);
    const eq = p.shortVenueDeposit + 600 * (3.5875 - markValue('put', s, 128, tau, 0.641));
    expect(eq).toBeCloseTo(600 * hypercallShortMargin({ spot: s, strike: 128, kind: 'put', tauYears: tau, vol: 0.641 }).mmUsd, 2);
  });
  it('more contracts on the same capital liquidate closer to spot; a short call on a rally', () => {
    const a = planHedgedShort({ ...base, contracts: 500 })!.liquidationNow as { spot: number };
    const b = planHedgedShort({ ...base, contracts: 800 })!.liquidationNow as { spot: number };
    expect(b.spot).toBeGreaterThan(a.spot);
    const c = planHedgedShort({ ...base, kind: 'call', sellPrice: 3.54, hedgePrice: 3.2 })!.liquidationNow as { spot: number };
    expect(c.spot).toBeGreaterThan(127.97);
  });
  it('flags a size the capital cannot carry, and uses Derive standard margin off Hypercall', () => {
    expect(planHedgedShort({ ...base, contracts: 5_000 })!.liquidationNow).toEqual({ belowNow: true });
    expect(planHedgedShort({ ...base, sellVenue: 'derive' })!.model).toBe('derive_standard');
  });
});

describe('σ distance and touch odds', () => {
  const base = {
    sellVenue: 'hypercall' as const, underlying: 'NVDA', kind: 'put' as const, spot: 127.97, strike: 128, tauYears: tau, vol: 0.641,
    sellPrice: 3.5875, hedgePrice: 3.24, feesPerContract: 0.038, capital: 23_000,
  };
  it('σ = |ln(level/spot)| / (IV·√T); touch = 2·N(−σ), end = N(−σ)', () => {
    const p = planHedgedShort({ ...base, contracts: 850 })!;
    expect(p.sigmaMove).toBeCloseTo(0.641 * Math.sqrt(tau), 12);
    const l = p.liquidationNow as { spot: number; sigmas: number; touchProb: number; endProb: number };
    expect(l.sigmas).toBeCloseTo(Math.abs(Math.log(l.spot / 127.97)) / p.sigmaMove, 9);
    expect(l.touchProb).toBeCloseTo(2 * normCdf(-l.sigmas), 12);
    expect(l.endProb).toBeCloseTo(normCdf(-l.sigmas), 12);
  });
  it('contractsForSigmas: the largest size whose liquidation is at least kσ away — one more is closer', () => {
    for (const k of [3, 4, 5]) {
      const n = contractsForSigmas(base, k);
      expect(n).toBeGreaterThan(0);
      const at = planHedgedShort({ ...base, contracts: n })!.liquidationNow as { sigmas: number };
      const over = planHedgedShort({ ...base, contracts: n + 1 })!.liquidationNow as { sigmas: number };
      expect(at.sigmas).toBeGreaterThanOrEqual(k);
      expect(over.sigmas).toBeLessThan(k);
    }
    expect(contractsForSigmas(base, 5)).toBeLessThan(contractsForSigmas(base, 3));
  });
});

describe('capitalDragUsd (row 127)', () => {
  it('is free up to and including the cutoff, full simple interest after it', () => {
    expect(capitalDragUsd(1000, 0.08, 14 / 365, 14)).toBe(0);
    expect(capitalDragUsd(1000, 0.08, 14.01 / 365, 14)).toBeCloseTo((1000 * 0.08 * 14.01) / 365, 9);
  });
  it('charges every trade with no cutoff', () => {
    expect(capitalDragUsd(1000, 0.08, 1 / 365)).toBeCloseTo(80 / 365, 9);
    expect(capitalDragUsd(1000, 0.08, 1 / 365, 0)).toBeCloseTo(80 / 365, 9);
  });
});
