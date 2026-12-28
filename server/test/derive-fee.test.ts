import { describe, expect, it } from 'vitest';
import { DERIVE_TAKER_ORDER_FEE_USDC, feeModels } from '../src/signals/fees';

/**
 * Real public taker fills on Derive (`public/get_trade_history`, read 2026-12-28; market fields only):
 * the `trade_fee` Derive charged must equal the model's per-contract fee × size + the order fee (DATA_SOURCES row 13).
 */
const derive = feeModels({ deriveTakerFeeBps: 3, oliveFeeNotionalBps: 5, oliveFeePremiumPct: 10, solanaFeeUsdc: 0.05 }).derive!;
const variable = (price: number, size: number, index: number) =>
  derive.perContract({ legPrice: price, notional: index, underlying: 'X', kind: 'call', strike: index, tteDays: 5, side: 'buy' }) * size;

describe('Derive taker fee against real fills', () => {
  it.each([
    ['book, 3 bp of the index', 'BTC-20270101-52000-C', 149, 0.1, 47974.855033488326, 1.539245651004],
    ['book, 12.5% premium cap', 'BTC-20261228-48000-C', 76, 0.01, 47794.85578648474, 0.195],
    ['book, stock option', 'NVDA-20261230-135-C', 3.67, 3, 137.538618892244, 0.223784757],
    ['RFQ, single leg', 'BTC-20270129-60000-C', 460.12404068919, 1, 48043.57535957265, 14.513072607871],
  ])('%s: %s', (_what, _instrument, price, size, index, fee) => {
    expect(variable(price, size, index) + derive.perOrder).toBeCloseTo(fee, 5);
  });

  it('was $0.50 before 2026-12-23, so only the order fee changed', () => {
    expect(variable(1.8, 60.9, 59.052360344281) + 0.5).toBeCloseTo(1.578886623413, 5); // SOL-20270326-40-P, 2026-12-23 13:01 UTC
    expect(DERIVE_TAKER_ORDER_FEE_USDC).toBe(0.1);
  });
});
