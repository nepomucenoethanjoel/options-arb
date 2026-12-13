import { describe, expect, it } from 'vitest';
import { feeModels, type FeeConfig } from '../src/signals/fees';

const base: FeeConfig = { deriveTakerFeeBps: 3, oliveFeeNotionalBps: 5, oliveFeePremiumPct: 10, solanaFeeUsdc: 0.05 };
const ctx = { legPrice: 4, notional: 175, underlying: 'NVDA', kind: 'put' as const, strike: 130, tteDays: 3, side: 'sell' as const };

describe('Hypercall fee (rows 38, 108)', () => {
  it('HYPERCALL_FEE_BPS sets the per-contract rate on notional', () => {
    expect(feeModels({ ...base, hypercallFeeBps: 0 }).hypercall!.perContract(ctx)).toBe(0);
    expect(feeModels({ ...base, hypercallFeeBps: 6.5 }).hypercall!.perContract(ctx)).toBeCloseTo(175 * 0.00065, 9);
  });
  it('unset falls back to the published 5 + 1.5 bp schedule', () => {
    expect(feeModels(base).hypercall!.perContract(ctx)).toBeCloseTo(175 * 0.00065, 9);
  });
});
