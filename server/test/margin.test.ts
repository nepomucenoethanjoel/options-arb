import { describe, expect, it } from 'vitest';
import { deriveStandardReq, pairCapitalUsd, shortLegInitialMargin, standardShortInitialMargin } from '../src/signals/margin';
import { hypercallShortMargin } from '../src/signals/hypercallMargin';

/** Derive's own worked examples (docs reference/standard-margin, read 2026-12-13 — row 108). */
describe('Derive standard initial margin', () => {
  it('short call: ETH 1900, 3 × 1800C at mark 120 → IM −$1215', () => {
    expect(3 * standardShortInitialMargin('ETH', 'call', 1900, 1800, 120)).toBeCloseTo(1215, 6);
  });
  it('short put: ETH 2000, 2 × 2400P at mark 430 → IM −$1484 (the strike leg binds)', () => {
    expect(2 * standardShortInitialMargin('ETH', 'put', 2000, 2400, 430)).toBeCloseTo(1484, 6);
  });
  it('OTM shrinks the spot leg to its floor', () => {
    // call: max(0.15 − 400/2000, 0.13)·2000 = 260; put: max((0.15 − 400/2000)·2000, 0.13·1600) = 208
    expect(standardShortInitialMargin('ETH', 'call', 2000, 2400, 5)).toBeCloseTo(265, 6);
    expect(standardShortInitialMargin('ETH', 'put', 2000, 1600, 5)).toBeCloseTo(213, 6);
  });
  it('per-group parameters, the strictest group for an asset Derive does not list', () => {
    expect(deriveStandardReq('NVDA')).toEqual({ maxSpot: 0.325, floor: 0.275, mm: 0.2 });
    expect(deriveStandardReq('XAUT')).toEqual({ maxSpot: 0.15, floor: 0.13, mm: 0.09 });
    expect(deriveStandardReq('ANT')).toEqual({ maxSpot: 0.375, floor: 0.325, mm: 0.25 });
  });
});

describe('pair capital', () => {
  const nvda130 = { underlying: 'NVDA', kind: 'put' as const, spot: 175, strike: 130, mark: 4.1, tauYears: 3 / 365, vol: 0.6 };
  it('Hypercall shorts use its portfolio model', () => {
    expect(shortLegInitialMargin('hypercall', nvda130)).toBeCloseTo(hypercallShortMargin({ ...nvda130 }).imUsd, 9);
  });
  it('long premium + short margin, margin capped at full collateral', () => {
    const im = shortLegInitialMargin('derive', nvda130)!;
    expect(pairCapitalUsd('derive', 3.86, 130, nvda130)).toBeCloseTo(3.86 + Math.min(im, 130), 9);
    // a deep ITM put's margin would exceed its strike — capped at the cash-secured amount
    expect(pairCapitalUsd('derive', 1, 50, { ...nvda130, strike: 50, spot: 10, mark: 40 })).toBe(51);
  });
  it('full collateral where the short is not a margined position (Olive LP) or unknown', () => {
    expect(pairCapitalUsd('olive', 3.86, 130, nvda130)).toBe(130);
    expect(pairCapitalUsd('derive', 3.86, 130, null)).toBe(130);
  });
});
