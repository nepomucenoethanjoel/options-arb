import { useState } from 'react';
import { VENUE_SPECS, type HeldLeg } from '@options-arb/shared';
import { num, usd } from '../format';
import { setDeriveWallet, useDeriveAccount } from '../deriveAccount';
import { WALLET_PATTERN, useHypercallAccount } from '../hypercallAccount';
import type { PositionMonitor } from '../positions';

const label = (l: Pick<HeldLeg, 'underlying' | 'strike' | 'kind' | 'expiryDate'>) =>
  `${l.underlying} ${l.strike}${l.kind === 'call' ? 'C' : 'P'} ${l.expiryDate.slice(0, 4)}-${l.expiryDate.slice(4, 6)}-${l.expiryDate.slice(6)}`;
const signed = (v: number | null, dp = 0) => (v == null ? '–' : <span className={v >= 0 ? 'pos-val' : 'neg-val'}>{usd(v, dp)}</span>);

function DeriveWalletForm() {
  const [draft, setDraft] = useState('');
  const valid = WALLET_PATTERN.test(draft.trim());
  return (
    <form className="account-wallet" onSubmit={(e) => { e.preventDefault(); if (valid) setDeriveWallet(draft.trim()); }}>
      <input type="text" spellCheck={false} placeholder="Derive wallet address (0x…)" value={draft} onChange={(e) => setDraft(e.target.value)} />
      <button type="submit" disabled={!valid}>Load positions</button>
      <span className="muted small">Read-only, Derive's public account read via this app's server, which keeps nothing. The address is kept in this browser only.</span>
    </form>
  );
}

/**
 * The owner's hedged pairs across Hypercall and Derive: what each locked at entry, what closing both legs now
 * at the fee-adjusted touch would net, and each venue's liquidation level, with in-browser alerts.
 */
export function PositionsPanel({ monitor, now = Date.now() }: { monitor: PositionMonitor; now?: number }) {
  const dr = useDeriveAccount();
  const hc = useHypercallAccount();
  const { pairs, unhedged, alerts, thresholds, setThresholds } = monitor;
  const [perm, setPerm] = useState(typeof Notification !== 'undefined' ? Notification.permission : 'denied');
  return (
    <div className="positions-panel">
      <div className="account-head">
        <strong>Derive account</strong>
        {dr.wallet && <span className="muted small mono">{`${dr.wallet.slice(0, 6)}…${dr.wallet.slice(-4)}`}</span>}
        {dr.subaccounts.map((s) => (
          <span key={s.subaccountId} className="account-kv mono">
            value {usd(s.value, 0)} · free for new trades {usd(s.imHeadroom, 0)} · buffer before liquidation {usd(s.mmHeadroom, 0)}
          </span>
        ))}
        {dr.error && <span className="neg-val small">read failed: {dr.error}</span>}
        {dr.loadedAt && <span className="muted small">{Math.max(0, Math.round((now - dr.loadedAt) / 1000))}s ago</span>}
        {dr.wallet && <button type="button" className="link small" onClick={() => setDeriveWallet(null)}>forget address</button>}
      </div>
      {!dr.wallet && <DeriveWalletForm />}
      {!hc.wallet && <div className="muted small">Add your Hypercall wallet in the account panel above to pair its legs.</div>}

      {alerts.length > 0 && (
        <div className="warn small">{alerts.map((a) => <div key={a.key}>⚠ {a.text}</div>)}</div>
      )}

      {pairs.length > 0 && (
        <div className="calc-table"><table className="venue-quotes">
          <thead>
            <tr>
              <th>Pair</th><th>Size</th><th>Long</th><th>Short</th>
              <th title="(short entry − long entry) × size, entries incl. fees where the venue reports them: what the pair pays if both legs settle at one price">Locked</th>
              <th title="Sell the long at its bid and buy the short back at its ask, after fees, at the app's latest quotes">Close now</th>
              <th>Of locked</th><th>Liquidation</th>
            </tr>
          </thead>
          <tbody>
            {pairs.map(({ pair, value, liquidations }) => (
              <tr key={pair.key}>
                <td className="mono">{label(pair)}</td>
                <td className="mono">{num(pair.size, 2)}</td>
                <td className="mono">{VENUE_SPECS[pair.long.venue].label} @ {num(pair.long.entry, 4)}</td>
                <td className="mono">{VENUE_SPECS[pair.short.venue].label} @ {num(pair.short.entry, 4)}</td>
                <td className="mono">{signed(value.lockedUsdc)}</td>
                <td className="mono">
                  {value.closeNowUsdc != null ? signed(value.closeNowUsdc) : <span className="muted">no quote on {value.missing.map((v) => VENUE_SPECS[v].label).join(' + ')}</span>}
                  {value.thinSize != null && <div className="muted small">only {num(value.thinSize, 2)} at the touch</div>}
                </td>
                <td className="mono">{value.captured != null ? `${(value.captured * 100).toFixed(0)}%` : '–'}</td>
                <td className="mono small">
                  {liquidations.length === 0 ? '–' : liquidations.map((l) => (
                    <div key={l.key}>{l.label.startsWith('Derive') ? 'Derive' : 'Hypercall acct'} {num(l.level, 2)} ({((l.level / l.spot - 1) * 100).toFixed(1)}%)</div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      {unhedged.length > 0 && (
        <div className="small">
          <span className="muted">Not hedged across venues: </span>
          {unhedged.map((l) => <span key={`${l.venue}|${l.instrument}`} className="mono">{VENUE_SPECS[l.venue].label} {label(l)} {l.amount > 0 ? '+' : ''}{num(l.amount, 2)} · </span>)}
        </div>
      )}
      {monitor.hasWallet && pairs.length === 0 && unhedged.length === 0 && <div className="muted small">No option positions read yet.</div>}

      <div className="small" style={{ marginTop: 6 }}>
        Alert when a liquidation level is within{' '}
        <input type="number" min={1} max={90} style={{ width: 48 }} value={Math.round(thresholds.liqWithin * 100)} onChange={(e) => setThresholds({ ...thresholds, liqWithin: Number(e.target.value) / 100 })} />% of spot,
        or closing now nets at least{' '}
        <input type="number" min={1} max={200} style={{ width: 48 }} value={Math.round(thresholds.captureAtLeast * 100)} onChange={(e) => setThresholds({ ...thresholds, captureAtLeast: Number(e.target.value) / 100 })} />% of the locked edge.{' '}
        {perm === 'granted' ? (
          <span className="muted">Browser notifications on (while this page is open).</span>
        ) : perm === 'denied' ? (
          <span className="muted">Browser notifications are blocked for this site; alerts show here only.</span>
        ) : (
          <button type="button" className="link" onClick={() => void Notification.requestPermission().then(setPerm)}>Turn on browser notifications</button>
        )}
      </div>
      <div className="muted small" style={{ marginTop: 4 }}>
        Close-now uses the app's latest quotes at the touch; a pair larger than the touch size fills partly at worse prices. Locked assumes both
        venues settle at one price (they have differed by about a cent). Liquidation: Derive's own per-position level; Hypercall's from the account
        model (row 109). Arithmetic only, not financial advice.
      </div>
    </div>
  );
}
