import { useState } from 'react';
import { planHypercallUnderlying, type HypercallPosition } from '@options-arb/shared';
import { liqText, num, sigmaText, touchText, usd } from '../format';
import { pricedUnderlying, setWallet, useHypercallAccount, WALLET_PATTERN } from '../hypercallAccount';

function WalletForm() {
  const [draft, setDraft] = useState('');
  const valid = WALLET_PATTERN.test(draft.trim());
  return (
    <form
      className="account-wallet"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) setWallet(draft.trim());
      }}
    >
      <input type="text" spellCheck={false} placeholder="Hypercall wallet address (0x…)" value={draft} onChange={(e) => setDraft(e.target.value)} />
      <button type="submit" disabled={!valid}>Load positions</button>
      <span className="muted small">Read-only, from Hypercall's public API in this browser. The address is kept in this browser only.</span>
    </form>
  );
}

function positionValue(p: HypercallPosition): string {
  return p.value == null ? '–' : usd(p.amount * p.value, 2);
}

/**
 * The owner's Hypercall account: Hypercall's reported equity and requirements, every position, and per
 * underlying the spot where the account liquidates (planHypercallUnderlying, row 109).
 */
export function AccountPanel({ now = Date.now() }: { now?: number }) {
  const s = useHypercallAccount();
  const [open, setOpen] = useState(true);
  if (!s.wallet) {
    return (
      <div className="account-panel">
        <div className="account-head"><strong>Hypercall account</strong></div>
        <WalletForm />
      </div>
    );
  }
  const a = s.account;
  const short = `${s.wallet.slice(0, 6)}…${s.wallet.slice(-4)}`;
  const underlyings = a ? [...new Set(a.positions.map((p) => p.underlying))] : [];
  return (
    <div className="account-panel">
      <div className="account-head">
        <button type="button" className="link" onClick={() => setOpen(!open)}>{open ? '▾' : '▸'} <strong>Hypercall account</strong></button>
        <span className="muted small mono">{short}</span>
        {a && (
          <span className="account-kv mono">
            equity {usd(a.equity, 0)} · IM {usd(a.imRequired, 0)} · MM {usd(a.mmRequired, 0)} · available {usd(a.equity - a.imRequired, 0)} · buffer {usd(a.equity - a.mmRequired, 0)}
          </span>
        )}
        {s.error && <span className="neg-val small">read failed: {s.error}</span>}
        {s.loadedAt && <span className="muted small">{Math.max(0, Math.round((now - s.loadedAt) / 1000))}s ago</span>}
        <button type="button" className="link small" onClick={() => setWallet(null)}>forget address</button>
      </div>
      {open && a && a.positions.length === 0 && <div className="muted small">No open positions.</div>}
      {open && a && a.mode !== 'portfolio' && (
        <div className="warn small">This account is on {a.mode} margin; the liquidation model covers portfolio margin only — the numbers above are Hypercall's.</div>
      )}
      {open && a && underlyings.map((u) => {
        const priced = pricedUnderlying(s, u, now);
        const plan = a.mode === 'portfolio' && priced && priced.input.legs.length > 0 && priced.others.length === 0 ? planHypercallUnderlying(priced.input) : null;
        const spot = priced?.input.spot ?? null;
        const positions = a.positions.filter((p) => p.underlying === u);
        return (
          <div key={u} className="account-underlying">
            <div className="calc-table"><table className="venue-quotes">
              <thead>
                <tr><th>{u}{spot != null ? ` · spot ${num(spot, 2)}` : ''}</th><th>Size</th><th>Entry</th><th>Value</th><th>uP&amp;L</th></tr>
              </thead>
              <tbody>
                {positions.map((p) => (
                  <tr key={p.symbol}>
                    <td className="mono">{p.symbol}</td>
                    <td className={`mono ${p.amount < 0 ? 'neg-val' : 'pos-val'}`}>{p.amount.toLocaleString()}</td>
                    <td className="mono">{usd(p.entryPrice, 4)}</td>
                    <td className="mono">{positionValue(p)}</td>
                    <td className={`mono ${p.unrealizedPnl >= 0 ? 'pos-val' : 'neg-val'}`}>{usd(p.unrealizedPnl, 2)}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
            {plan && spot != null ? (
              <div className="calc-table"><table className="venue-quotes">
                <thead>
                  <tr>
                    <th>Account liquidates if {u}</th><th>Now</th><th title="Distance in one-σ moves to the largest short's expiry">σ away</th>
                    <th title="Chance spot reaches the level before that expiry: 2·N(−σ), lognormal — real tails, gaps and jumps are fatter">Touch odds</th>
                    <th>Last 24 h</th><th>IV +20 pts</th>
                  </tr>
                </thead>
                <tbody>
                  {(['down', 'up'] as const)
                    .filter((d) => !('none' in (d === 'down' ? plan.liquidationDown : plan.liquidationUp)))
                    .map((d) => {
                      const [now0, day, vol] = d === 'down' ? [plan.liquidationDown, plan.lastDayDown, plan.volUpDown] : [plan.liquidationUp, plan.lastDayUp, plan.volUpUp];
                      return (
                        <tr key={d}>
                          <td>{d === 'down' ? 'falls to' : 'rises to'}</td>
                          <td className="mono">{liqText(now0, spot)}</td>
                          <td className="mono">{sigmaText(now0)}</td>
                          <td className="mono">{touchText(now0)}</td>
                          <td className="mono">{liqText(day, spot)}</td>
                          <td className="mono">{liqText(vol, spot)}</td>
                        </tr>
                      );
                    })}
                </tbody>
              </table></div>
            ) : (
              <div className="muted small">
                {priced && priced.others.length > 0
                  ? `Holds ${priced.others.join(', ')} — perps aren't in the liquidation model.`
                  : 'No live marks for these positions yet.'}
              </div>
            )}
            {priced && priced.unpriced.length > 0 && <div className="muted small">Not modelled (no live mark): {priced.unpriced.join(', ')}.</div>}
          </div>
        );
      })}
      {open && a && (
        <div className="muted small" style={{ marginTop: 4 }}>
          Equity and requirements are Hypercall's. Liquidation levels move one underlying's spot at a time on Hypercall's portfolio-margin
          model (row 83), with the rest of the account held at Hypercall's reported requirement; hedges on other venues don't count here.
          Estimate only, not financial advice.
        </div>
      )}
    </div>
  );
}
