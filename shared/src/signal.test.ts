import { describe, expect, it } from 'vitest';
import { fitToCash, orderFeesUsdc, payPerThousand, signalCashFit } from './signal';
import type { Signal } from './types';

describe('fitToCash', () => {
  it('gives the whole clip, unrounded, when the cash covers it', () => {
    expect(fitToCash({ size: 0.3333, totalUsdc: 335.4, capitalPerContractUsdc: 8_000, orderFeesUsdc: 1 }, 5_000)).toEqual({
      contracts: 0.3333, totalUsdc: 335.4, cashUsedUsdc: 0.3333 * 8_000,
    });
  });

  it('scales a gap the cash cannot fill: $322.82 on $49,626 pays about $32 on $5,000 (2026-12-25)', () => {
    const fit = fitToCash({ size: 5, totalUsdc: 322.82, capitalPerContractUsdc: 49_626 / 5 }, 5_000)!;
    expect(fit.contracts).toBe(0.5); // 0.5037 rounded down
    expect(fit.totalUsdc).toBeCloseTo(32.28, 2);
    expect(fit.cashUsedUsdc).toBeLessThanOrEqual(5_000);
  });

  it('keeps the fixed order fees whole, so a small fit can lose money', () => {
    const clip = { size: 10, totalUsdc: 9.5, capitalPerContractUsdc: 1_000, orderFeesUsdc: 0.5 };
    expect(fitToCash(clip, 5_000)!.totalUsdc).toBeCloseTo(4.5, 9);
    expect(fitToCash(clip, 400)!.totalUsdc).toBeCloseTo(-0.1, 9);
  });

  it('carries nothing under 0.01 contracts, and says nothing without a size, a total or a capital figure', () => {
    const clip = { size: 1, totalUsdc: 100, capitalPerContractUsdc: 50_000 };
    expect(fitToCash(clip, 400)).toEqual({ contracts: 0, totalUsdc: 0, cashUsedUsdc: 0 });
    for (const o of [{ size: null }, { size: 0 }, { totalUsdc: null }, { capitalPerContractUsdc: null }, { capitalPerContractUsdc: 0 }]) expect(fitToCash({ ...clip, ...o }, 5_000)).toBeNull();
  });
});

describe('payPerThousand', () => {
  it('scales the clip to $1,000 of capital and keeps the order fees whole', () => {
    // 0.5 of 5 contracts at $2,000 each: a tenth of the $51 before fees, less the whole $1 fee.
    expect(payPerThousand({ size: 5, totalUsdc: 50, capitalPerContractUsdc: 2_000, orderFeesUsdc: 1 })).toBeCloseTo(4.1, 9);
  });
  it('is the whole clip when it needs less than $1,000, and null when the capital is unknown', () => {
    expect(payPerThousand({ size: 4, totalUsdc: 17, capitalPerContractUsdc: 221, orderFeesUsdc: 0.5 })).toBe(17);
    expect(payPerThousand({ size: 4, totalUsdc: 17, capitalPerContractUsdc: null })).toBeNull();
  });
});

describe('signalCashFit', () => {
  const s = (o: Partial<Signal>) => ({ netAfterCapitalUsdc: 2, maxExecutableSize: 100, totalNetUsdc: 199.45, expectedTotalNetUsdc: null, capitalUsdc: 100, ...o }) as Signal;

  it('reads the fixed fees out of the quoted total', () => {
    expect(orderFeesUsdc(s({}))).toBeCloseTo(0.55, 9);
    expect(orderFeesUsdc(s({ totalNetUsdc: null }))).toBe(0);
    expect(signalCashFit(s({}), 1_000)!.totalUsdc).toBeCloseTo(2 * 10 - 0.55, 9);
  });

  it("starts from the honest clip: Olive's best smaller clip, not the quoted full one", () => {
    const olive = s({ expectedTotalNetUsdc: -40, bestClipSize: 30, bestClipExpectedTotalUsdc: 29.45 });
    expect(signalCashFit(olive, 10_000)).toMatchObject({ contracts: 30, totalUsdc: 29.45 });
    expect(signalCashFit(olive, 1_500)!.totalUsdc).toBeCloseTo(30 * 0.5 - 0.55, 9);
  });

  it('is null where the signal has no capital figure', () => {
    expect(signalCashFit(s({ capitalUsdc: null }), 5_000)).toBeNull();
  });
});
