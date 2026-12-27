import { useMemo, useState, type ReactNode } from 'react';
import {
  MS_PER_YEAR,
  additionalContractsForSigmas,
  contractsForSigmas,
  maxAdditionalContracts,
  planHedgedShort,
  planHypercallUnderlying,
  type AccountUnderlyingInput,
  type MatchRow,
  type OptionKind,
  type Signal,
} from '@options-arb/shared';
import { fmtSize, liqText, num, pctText, sigmaText, touchText, usd } from '../format';
import { pricedUnderlying, useHypercallAccount } from '../hypercallAccount';
import { venueLabel } from '../venues';

interface StackTrade {
  kind: OptionKind;
  strike: number;
  tauYears: number;
  vol: number;
  sellPrice: number;
  hedgePrice: number;
  feesPerContract: number;
  levelGapPerContract: number;
}

/**
 * The trade stacked on the owner's Hypercall account: rows sized so the ACCOUNT's liquidation sits
 * 5σ / 4σ / 3σ away, then the most its equity opens (IM after the trade ≤ equity), then any typed size.
 */
function AccountStack({ input, trade, custom, buyLabel, positions, memoKey }: { input: AccountUnderlyingInput; trade: StackTrade; custom: number | null; buyLabel: string; positions: number; memoKey: string }) {
  // Recomputed only when the account, the quotes or the size change (memoKey), not on every parent render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rows = useMemo(() => {
    const leg = { kind: trade.kind, strike: trade.strike, tauYears: trade.tauYears, vol: trade.vol };
    const max = maxAdditionalContracts(input, leg, 'sell', trade.sellPrice);
    const labelled = new Map<number, string>();
    for (const k of SIGMA_ROWS) {
      const n = additionalContractsForSigmas(input, leg, 'sell', trade.sellPrice, k, max);
      if (n > 0 && n < max && !labelled.has(n)) labelled.set(n, `${k}σ`);
    }
    if (max > 0 && !labelled.has(max)) labelled.set(max, 'max');
    if (custom != null && custom > 0 && !labelled.has(custom)) labelled.set(custom, '');
    return [...labelled.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([n, label]) => ({ n, label, p: planHypercallUnderlying(input, { leg: { ...leg, amount: -n }, price: trade.sellPrice })! }));
  }, [memoKey, custom]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const before = useMemo(() => planHypercallUnderlying(input), [memoKey]);
  const down = trade.kind === 'put';
  const pick = (p: NonNullable<typeof before>) => (down ? [p.liquidationDown, p.lastDayDown, p.volUpDown] : [p.liquidationUp, p.lastDayUp, p.volUpUp]);
  const spot = input.spot;
  return (
    <>
      <div className="kv-grid">
        <div><span className="k">Account equity / available</span><span className="v mono">{usd(input.equity, 0)} / {usd(input.equity - input.imRequired, 0)}</span></div>
        <div><span className="k">Account liquidation today</span><span className="v mono">{before ? `${liqText(pick(before)[0], spot)} · ${sigmaText(pick(before)[0])}` : '–'}</span></div>
        <div><span className="k">Positions on this underlying</span><span className="v mono">{positions}</span></div>
      </div>
      {rows.length > 0 ? (
        <div className="calc-table"><table className="venue-quotes">
          <thead>
            <tr>
              <th>Add</th><th>Edge</th><th title={`Premium for the hedge, paid on ${buyLabel}`}>Hedge cost</th><th>Available after</th>
              <th title="Where the whole account's equity falls below maintenance, with this trade added">Account liquidation</th>
              <th>σ away</th><th>Touch odds</th><th>Last 24 h</th><th>IV +20 pts</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ n, label, p }) => {
              const [l, day, vol] = pick(p);
              return (
                <tr key={n} className={n === custom ? 'calc-custom' : undefined}>
                  <td className="mono">{n.toLocaleString()}{label ? <span className="muted small"> {label}</span> : null}</td>
                  <td className="mono">{usd((trade.sellPrice - trade.hedgePrice - trade.feesPerContract - trade.levelGapPerContract) * n, 0)}</td>
                  <td className="mono">{usd(trade.hedgePrice * n, 0)}</td>
                  <td className={`mono ${p.available < 0 ? 'neg-val' : ''}`}>{usd(p.available, 0)}</td>
                  <td className="mono">{liqText(l, spot)}</td>
                  <td className="mono">{sigmaText(l)}</td>
                  <td className="mono">{touchText(l)}</td>
                  <td className="mono">{liqText(day, spot)}</td>
                  <td className="mono">{liqText(vol, spot)}</td>
                </tr>
              );
            })}
          </tbody>
        </table></div>
      ) : (
        <div className="muted small">The account has no room to add this short.</div>
      )}
    </>
  );
}

const CAPITAL_KEY = 'options-arb.capital';

function readCapital(): number {
  const v = Number(globalThis.localStorage?.getItem(CAPITAL_KEY));
  return Number.isFinite(v) && v > 0 ? v : 10_000;
}

const SIGMA_ROWS = [5, 4, 3] as const;

/**
 * Sizing and liquidation for selling this contract on the pair's sell venue and buying the hedge on
 * the buy venue, prefilled from the live quotes. Only the capital is entered (kept in this browser).
 * The short venue never sees the hedge, so it is margined alone (planHedgedShort, row 108).
 */
export function PositionCalculator({ signal, row, now = Date.now() }: { signal: Signal; row: MatchRow | null; now?: number }) {
  const [capital, setCapital] = useState(readCapital);
  const [custom, setCustom] = useState<number | null>(null);
  const account = useHypercallAccount(signal.sellVenue === 'hypercall' ? signal.underlying : undefined);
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
    levelGapPerContract: signal.indexGapUsdc ?? 0,
    contracts,
    capital,
  });
  const base = planHedgedShort(input(0));
  if (!base) return null;
  const max = base.maxContracts;
  const { contracts: _c, ...sizing } = input(0);
  // Rows sized so liquidation sits 5σ / 4σ / 3σ away, then the most the capital opens, then any typed size.
  // A σ size that reaches the capital limit is the max row, not a σ row.
  const labelled = new Map<number, string>();
  for (const k of SIGMA_ROWS) {
    const n = contractsForSigmas(sizing, k);
    if (n > 0 && n < max && !labelled.has(n)) labelled.set(n, `${k}σ`);
  }
  if (max > 0 && !labelled.has(max)) labelled.set(max, 'max');
  if (custom != null && custom > 0 && !labelled.has(custom)) labelled.set(custom, '');
  const plans = [...labelled.entries()].sort((a, b) => a[0] - b[0]).map(([n, label]) => ({ n, label, p: planHedgedShort(input(n))! }));
  const modelLabel = base.model === 'hypercall' ? `${venueLabel(sell)} portfolio margin` : `Derive standard margin${sell === 'derive' ? '' : ` (applied to ${venueLabel(sell)})`}`;

  // On Hypercall with the owner's account loaded (portfolio margin, no perps on this underlying), size against the account.
  const priced = sell === 'hypercall' && account.account?.mode === 'portfolio' ? pricedUnderlying(account, signal.underlying, now, { vol: base.vol, tauYears }) : null;
  const stackInput: AccountUnderlyingInput | null = priced && priced.others.length === 0 ? { ...priced.input, sigmaVol: base.vol, sigmaTau: tauYears } : null;
  const stable = stackInput;
  const trade: StackTrade = { kind: signal.kind, strike: signal.strike, tauYears, vol: base.vol, sellPrice: signal.exitPriceUsdc, hedgePrice: signal.entryPriceUsdc, feesPerContract: signal.costsUsdc ?? 0, levelGapPerContract: signal.indexGapUsdc ?? 0 };
  // Time moves in quarter-hours here so a re-render alone doesn't redo the sizing search.
  const stackKey = stackInput ? JSON.stringify([stackInput.legs.map((l) => [l.strike, l.kind, l.amount, l.vol, Math.round(l.tauYears * 8760 * 4)]), stackInput.spot, stackInput.equity, stackInput.imRequired, stackInput.mmRequired, trade.vol, trade.sellPrice, trade.hedgePrice, trade.feesPerContract, trade.levelGapPerContract, Math.round(tauYears * 8760 * 4)]) : '';
  const standalone = (children: ReactNode) =>
    stable ? (
      <details className="calc-standalone">
        <summary>As a fresh position instead (capital entered here)</summary>
        {children}
      </details>
    ) : (
      children
    );

  return (
    <>
      <h3>Position size and liquidation — sell on {venueLabel(sell)}, hedge on {venueLabel(buy)}</h3>
      {stable && (
        <>
          <div className="muted small">Stacked on your Hypercall account ({account.account!.positions.length} positions), read live from Hypercall.</div>
          <div className="calc-inputs">
            <label>
              Contracts (optional)
              <input type="number" min={0} step={10} value={custom ?? ''} placeholder="e.g. 100" onChange={(e) => setCustom(e.target.value === '' ? null : Math.floor(Number(e.target.value)))} />
            </label>
          </div>
          <AccountStack input={stable} trade={trade} custom={custom} buyLabel={venueLabel(buy)} positions={stable.legs.length} memoKey={stackKey} />
        </>
      )}
      {sell === 'hypercall' && account.wallet && !stable && (
        <div className="muted small">
          {account.account?.mode && account.account.mode !== 'portfolio'
            ? 'Your Hypercall account is not on portfolio margin — sizing below is as a fresh position.'
            : priced && priced.others.length > 0
              ? `Your account holds ${priced.others.join(', ')} on ${signal.underlying} — perps aren't modelled, so sizing below is as a fresh position.`
              : 'Loading your Hypercall account…'}
        </div>
      )}
      {standalone(<>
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
        {!stable && (
          <label>
            Contracts (optional)
            <input type="number" min={0} step={10} value={custom ?? ''} placeholder={String(plans[0]?.n ?? max)} onChange={(e) => setCustom(e.target.value === '' ? null : Math.floor(Number(e.target.value)))} />
          </label>
        )}
      </div>
      <div className="kv-grid">
        <div><span className="k">Sell / hedge price</span><span className="v mono">{usd(signal.exitPriceUsdc, 4)} / {usd(signal.entryPriceUsdc, 4)}</span></div>
        <div><span className="k">Quoted size (sell / hedge)</span><span className="v mono">{fmtSize(sq?.bidSize)} / {fmtSize(bq?.askSize)}</span></div>
        <div><span className="k">Edge / contract after fees{signal.indexGapUsdc ? ' and index gap' : ''}</span><span className="v mono">{usd(base.edgePerContract, 3)}</span></div>
        <div><span className="k">Initial / maint. margin / ctr</span><span className="v mono" title={modelLabel}>{usd(base.imPerContract)} / {usd(base.mmPerContract)}</span></div>
        <div><span className="k">Capital / contract</span><span className="v mono" title="Hedge premium + fees + the short's initial margin, net of the sale's credit over its mark">{usd(base.capitalPerContract)}</span></div>
        <div><span className="k">Max contracts to open</span><span className="v mono">{max.toLocaleString()}</span></div>
        <div><span className="k">1σ move to expiry</span><span className="v mono" title={`${venueLabel(sell)} mark IV × √(time to expiry)`}>±{(base.sigmaMove * 100).toFixed(1)}% (±{num(spot * base.sigmaMove, 2)})</span></div>
      </div>
      {plans.length > 0 && (
        <div className="calc-table"><table className="venue-quotes">
          <thead>
            <tr>
              <th>Contracts</th><th>{venueLabel(sell)} deposit</th><th>Edge</th>
              <th title={`${signal.underlying} level where ${venueLabel(sell)} equity falls below maintenance`}>Liquidation now</th>
              <th title="Distance to the liquidation level in one-σ moves to expiry">σ away</th>
              <th title="Chance spot reaches the level before expiry: 2·N(−σ), lognormal — real tails, gaps and jumps are fatter">Touch odds</th>
              <th>Last 24 h</th><th>IV +20 pts</th>
            </tr>
          </thead>
          <tbody>
            {plans.map(({ n, label, p }) => (
              <tr key={n} className={n === custom ? 'calc-custom' : undefined}>
                <td className="mono">{n.toLocaleString()}{label ? <span className="muted small"> {label}</span> : null}</td>
                <td className="mono">{usd(p.shortVenueDeposit, 0)}</td>
                <td className="mono">{usd(p.edgePerContract * n, 0)}</td>
                <td className="mono">{liqText(p.liquidationNow, spot)}</td>
                <td className="mono">{'sigmas' in p.liquidationNow ? `${p.liquidationNow.sigmas.toFixed(1)}σ` : '–'}</td>
                <td className="mono">{'touchProb' in p.liquidationNow ? pctText(p.liquidationNow.touchProb) : '–'}</td>
                <td className="mono">{liqText(p.liquidationLastDay, spot)}</td>
                <td className="mono">{liqText(p.liquidationVolUp, spot)}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      <div className="muted small" style={{ marginTop: 6 }}>
        {modelLabel}, short valued at Black-Scholes at {venueLabel(sell)}'s mark IV {num(base.vol * 100, 1)}% (spot {num(spot, 2)}). Capital
        pays for the hedge first; the rest sits on {venueLabel(sell)}, which doesn't see the hedge. Prices are this cycle's quotes —
        larger sizes may fill worse on either leg. σ and touch odds assume a lognormal path at that IV; real moves have fatter
        tails and can gap past the level. Estimate only, not financial advice.
      </div>
      </>)}
    </>
  );
}
