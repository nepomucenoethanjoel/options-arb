import { useState } from 'react';
import { MS_PER_YEAR, planHedgedShort, type Liquidation, type MatchRow, type Signal } from '@options-arb/shared';
import { fmtSize, num, usd } from '../format';
import { venueLabel } from '../venues';

const CAPITAL_KEY = 'options-arb.capital';

function readCapital(): number {
  const v = Number(globalThis.localStorage?.getItem(CAPITAL_KEY));
  return Number.isFinite(v) && v > 0 ? v : 10_000;
}

function liqText(l: Liquidation, spot: number): string {
  if ('belowNow' in l) return 'below MM now';
  if ('none' in l) return 'none';
  return `${l.spot.toFixed(2)} (${((l.spot / spot - 1) * 100).toFixed(1)}%)`;
}

/**
 * Sizing and liquidation for selling this contract on the pair's sell venue and buying the hedge on
 * the buy venue, prefilled from the live quotes. Only the capital is entered (kept in this browser).
 * The short venue never sees the hedge, so it is margined alone (planHedgedShort, row 108).
 */
export function PositionCalculator({ signal, row, now = Date.now() }: { signal: Signal; row: MatchRow | null; now?: number }) {
  const [capital, setCapital] = useState(readCapital);
  const [custom, setCustom] = useState<number | null>(null);
  const sell = signal.sellVenue;
  const buy = signal.buyVenue;
  if (!sell || !buy || sell === 'olive' || signal.flags.includes('direction_limited')) return null;
  const sq = row?.legs[sell]?.quote ?? null;
  const bq = row?.legs[buy]?.quote ?? null;
  const spot = sq?.indexPrice ?? bq?.indexPrice ?? null;
  const tauYears = (signal.expiryTs - now) / MS_PER_YEAR;
  if (spot == null || signal.exitPriceUsdc == null || signal.entryPriceUsdc == null || !(tauYears > 0)) return null;

  const input = (contracts: number) => ({
    sellVenue: sell,
    underlying: signal.underlying,
    kind: signal.kind,
    spot,
    strike: signal.strike,
    tauYears,
    vol: sq?.iv ?? null,
    sellPrice: signal.exitPriceUsdc!,
    hedgePrice: signal.entryPriceUsdc!,
    feesPerContract: signal.costsUsdc ?? 0,
    contracts,
    capital,
  });
  const base = planHedgedShort(input(0));
  if (!base) return null;
  const max = base.maxContracts;
  const step = max >= 200 ? 50 : max >= 40 ? 10 : 1;
  const ladder = [...new Set([0.25, 0.5, 0.75, 1].map((f) => Math.floor((max * f) / step) * step).filter((n) => n > 0))];
  const sizes = custom != null && custom > 0 && !ladder.includes(custom) ? [...ladder, custom].sort((a, b) => a - b) : ladder;
  const plans = sizes.map((n) => ({ n, p: planHedgedShort(input(n))! }));
  const modelLabel = base.model === 'hypercall' ? `${venueLabel(sell)} portfolio margin` : `Derive standard margin${sell === 'derive' ? '' : ` (applied to ${venueLabel(sell)})`}`;

  return (
    <>
      <h3>Position size and liquidation — sell on {venueLabel(sell)}, hedge on {venueLabel(buy)}</h3>
      <div className="calc-inputs">
        <label>
          Capital, both venues
          <input
            type="number"
            min={0}
            step={500}
            value={capital}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isFinite(v) && v >= 0) {
                setCapital(v);
                globalThis.localStorage?.setItem(CAPITAL_KEY, String(v));
              }
            }}
          />
        </label>
        <label>
          Contracts (optional)
          <input type="number" min={0} step={10} value={custom ?? ''} placeholder={String(ladder[1] ?? max)} onChange={(e) => setCustom(e.target.value === '' ? null : Math.floor(Number(e.target.value)))} />
        </label>
      </div>
      <div className="kv-grid">
        <div><span className="k">Sell / hedge price</span><span className="v mono">{usd(signal.exitPriceUsdc, 4)} / {usd(signal.entryPriceUsdc, 4)}</span></div>
        <div><span className="k">Quoted size (sell / hedge)</span><span className="v mono">{fmtSize(sq?.bidSize)} / {fmtSize(bq?.askSize)}</span></div>
        <div><span className="k">Edge / contract after fees</span><span className="v mono">{usd(base.edgePerContract, 3)}</span></div>
        <div><span className="k">Initial / maint. margin / ctr</span><span className="v mono" title={modelLabel}>{usd(base.imPerContract)} / {usd(base.mmPerContract)}</span></div>
        <div><span className="k">Capital / contract</span><span className="v mono" title="Hedge premium + fees + the short's initial margin, net of the sale's credit over its mark">{usd(base.capitalPerContract)}</span></div>
        <div><span className="k">Max contracts to open</span><span className="v mono">{max.toLocaleString()}</span></div>
      </div>
      {plans.length > 0 && (
        <table className="venue-quotes">
          <thead>
            <tr>
              <th>Contracts</th><th>{venueLabel(sell)} deposit</th><th>Edge</th>
              <th title={`${signal.underlying} level where ${venueLabel(sell)} equity falls below maintenance`}>Liquidation now</th>
              <th>Last 24 h</th><th>IV +20 pts</th>
            </tr>
          </thead>
          <tbody>
            {plans.map(({ n, p }) => (
              <tr key={n} className={n === custom ? 'calc-custom' : undefined}>
                <td className="mono">{n.toLocaleString()}</td>
                <td className="mono">{usd(p.shortVenueDeposit, 0)}</td>
                <td className="mono">{usd(p.edgePerContract * n, 0)}</td>
                <td className="mono">{liqText(p.liquidationNow, spot)}</td>
                <td className="mono">{liqText(p.liquidationLastDay, spot)}</td>
                <td className="mono">{liqText(p.liquidationVolUp, spot)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="muted small" style={{ marginTop: 6 }}>
        {modelLabel}, short valued at Black-Scholes at {venueLabel(sell)}'s mark IV {num(base.vol * 100, 1)}% (spot {num(spot, 2)}). Capital
        pays for the hedge first; the rest sits on {venueLabel(sell)}, which doesn't see the hedge. Prices are this cycle's quotes —
        larger sizes may fill worse on either leg. Estimate only, not financial advice.
      </div>
    </>
  );
}
