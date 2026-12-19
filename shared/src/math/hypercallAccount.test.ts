import { describe, expect, it } from 'vitest';
import { hypercallPortfolioMargin, hypercallShortMargin, markValue } from './margin';
import { additionalContractsForSigmas, maxAdditionalContracts, parseHypercallPortfolio, planHypercallUnderlying } from './hypercallAccount';

// Shape of a live GET /portfolio response (2026-12-14), values made up, no address.
const response = {
  success: true,
  error: null,
  data: {
    positions: [
      { symbol: 'NVDA-20261216-128-P', amount: '-500', entry_price: '4.0334', unrealized_pnl: '599.07', instrument_type: 'option', notional_value: '-1417.62' },
      { symbol: 'NVDA-20261216-127-P', amount: '-107', entry_price: '3.1135', unrealized_pnl: '81.94', instrument_type: 'option', notional_value: '-251.21' },
      { symbol: 'BTC', amount: '0.01', entry_price: '47000', unrealized_pnl: '1', instrument_type: 'perp', notional_value: '477' },
      { symbol: 'ETH-20261218-1500-C', amount: '0', entry_price: '10', unrealized_pnl: '0', instrument_type: 'option', notional_value: '0' },
    ],
    margin_mode: 'portfolio',
    margin_summary: { mode: 'portfolio', equity: '21997', initial_margin: '11294', maintenance_margin: '12900' },
    span_margin: { equity: '21997', initial_margin_required: '10703', maintenance_margin_required: '9097', scanning_risk: '10703', option_floor: '9655', gamma_overlay: '0' },
    portfolio_snapshot_timestamp_ms: 1797250000000,
  },
};

describe('parseHypercallPortfolio (row 109)', () => {
  it('reads requirements from span_margin and signed option positions; skips zero size', () => {
    const a = parseHypercallPortfolio(response)!;
    expect(a).toMatchObject({ mode: 'portfolio', equity: 21997, imRequired: 10703, mmRequired: 9097, snapshotTs: 1797250000000 });
    expect(a.positions).toHaveLength(3);
    expect(a.positions[0]).toMatchObject({ underlying: 'NVDA', kind: 'put', strike: 128, expiryDate: '20261216', amount: -500, entryPrice: 4.0334 });
    expect(a.positions[0].value).toBeCloseTo(2.83524, 5);
    expect(a.positions[2]).toMatchObject({ underlying: 'BTC', instrumentType: 'perp', kind: null });
  });
  it('rejects an error body', () => {
    expect(parseHypercallPortfolio({ success: false, data: null, error: 'bad wallet' })).toBeNull();
  });
});

const tau = (56.5 / 24) / 365;
const legs = [
  { kind: 'put' as const, strike: 128, tauYears: tau, vol: 0.63995, amount: -500 },
  { kind: 'put' as const, strike: 127, tauYears: tau, vol: 0.64456, amount: -107 },
];

describe('hypercallPortfolioMargin', () => {
  it('one short contract is hypercallShortMargin', () => {
    const one = hypercallPortfolioMargin([{ kind: 'call', strike: 128, tauYears: 3.21 / 365, vol: 0.64, amount: -1 }], 128.01);
    expect(one.im).toBeCloseTo(hypercallShortMargin({ spot: 128.01, strike: 128, kind: 'call', tauYears: 3.21 / 365, vol: 0.64 }).imUsd, 12);
  });
  it("the owner's account (500 × 128-P + 107 × 127-P short, spot 127.55): IM ≈ Hypercall's $10,703", () => {
    const m = hypercallPortfolioMargin(legs, 127.55);
    expect(m.im).toBeGreaterThan(10_703 * 0.98);
    expect(m.im).toBeLessThan(10_703 * 1.02);
    expect(m.mm).toBeCloseTo(0.85 * m.im, 9);
    expect(m.value).toBeCloseTo(-500 * markValue('put', 127.55, 128, tau, 0.63995) - 107 * markValue('put', 127.55, 127, tau, 0.64456), 9);
  });
});

describe('planHypercallUnderlying', () => {
  const input = { spot: 127.55, legs, equity: 21_997, imRequired: 10_703, mmRequired: 9_097, sigmaVol: 0.64, sigmaTau: tau };
  it('now matches the reported totals; short puts liquidate on a fall, at equity = MM', () => {
    const p = planHypercallUnderlying(input)!;
    expect(p.im).toBeCloseTo(10_703, 6);
    expect(p.available).toBeCloseTo(11_294, 6);
    expect(p.buffer).toBeCloseTo(12_900, 6);
    expect(p.liquidationUp).toEqual({ none: true });
    const s = (p.liquidationDown as { spot: number }).spot;
    expect(s).toBeGreaterThan(98);
    expect(s).toBeLessThan(106);
  });
  it('selling more of the 127-P credits the sale and moves liquidation toward spot', () => {
    const leg = { kind: 'put' as const, strike: 127, tauYears: tau, vol: 0.64456 };
    const before = planHypercallUnderlying(input)!;
    const after = planHypercallUnderlying(input, { leg: { ...leg, amount: -107 }, price: 3.06 })!;
    expect(after.equity).toBeCloseTo(21_997 + 107 * (3.06 - markValue('put', 127.55, 127, tau, 0.64456)), 6);
    expect((after.liquidationDown as { spot: number }).spot).toBeGreaterThan((before.liquidationDown as { spot: number }).spot);
    expect(after.available).toBeLessThan(before.available);
  });
  it('max contracts stops where IM after the trade meets equity; σ sizing stays inside it', () => {
    const leg = { kind: 'put' as const, strike: 127, tauYears: tau, vol: 0.64456 };
    const max = maxAdditionalContracts(input, leg, 'sell', 3.06);
    expect(planHypercallUnderlying(input, { leg: { ...leg, amount: -max }, price: 3.06 })!.available).toBeGreaterThanOrEqual(0);
    expect(planHypercallUnderlying(input, { leg: { ...leg, amount: -(max + 1) }, price: 3.06 })!.available).toBeLessThan(0);
    const n3 = additionalContractsForSigmas(input, leg, 'sell', 3.06, 3, max);
    const n4 = additionalContractsForSigmas(input, leg, 'sell', 3.06, 4, max);
    expect(n4).toBeLessThan(n3);
    const at = planHypercallUnderlying(input, { leg: { ...leg, amount: -n3 }, price: 3.06 })!.liquidationDown as { sigmas: number };
    const over = planHypercallUnderlying(input, { leg: { ...leg, amount: -(n3 + 1) }, price: 3.06 })!.liquidationDown as { sigmas: number };
    expect(at.sigmas).toBeGreaterThanOrEqual(3);
    expect(over.sigmas).toBeLessThan(3);
  });
});

describe('maxAdditionalContracts in fractional steps', () => {
  // BTC Dec-17 45,250C, 3 h out (2026-12-17 screens): $20,767.55 available, sold at $84.41, 45.3% IV.
  // Hypercall showed $6,679.67 IM per contract (≈3.1 fit); this model asks ~$7,064 (2.94) — conservative.
  const tau = 3 / 8760;
  const input = { spot: 45_083, legs: [], equity: 20_767.55, imRequired: 0, mmRequired: 0, sigmaVol: 0.453, sigmaTau: tau };
  const leg = { kind: 'call' as const, strike: 45_250, tauYears: tau, vol: 0.453 };
  const avail = (n: number) => planHypercallUnderlying(input, { leg: { ...leg, amount: -n }, price: 84.41 })!.available;
  it('finds the last 0.01 that fits; whole contracts round it down', () => {
    const n = maxAdditionalContracts(input, leg, 'sell', 84.41, 1_000_000, 0.01);
    expect(n).toBeGreaterThan(2.5);
    expect(n).toBeLessThan(3.2);
    expect(avail(n)).toBeGreaterThanOrEqual(0);
    expect(avail(n + 0.01)).toBeLessThan(0);
    expect(maxAdditionalContracts(input, leg, 'sell', 84.41)).toBe(Math.floor(n));
  });
  it('stops at the cap (the book size)', () => {
    expect(maxAdditionalContracts(input, leg, 'sell', 84.41, 1.37, 0.01)).toBe(1.37);
    expect(maxAdditionalContracts(input, leg, 'sell', 84.41, 0.004, 0.01)).toBe(0);
  });
});

