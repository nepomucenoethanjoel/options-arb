import { useEffect, useState } from 'react';
import { fitToCash, type CashFit } from '@options-arb/shared';
import { fetchLasting, type LastingResponse, type LastingRunView } from '../api';
import { fmtSize, usd } from '../format';
import { venueLabel } from '../venues';
import { useCash } from '../cash';
import { CashFitValue } from './CashFit';

const KIND_LABEL: Record<string, string> = {
  index_drift: 'index drift',
  olive_iv: 'Olive AMM vol',
  maker_quote: 'RFQ maker',
  book_outlier: 'book off its mark',
  book_gap: 'book gap',
};

const KIND_TITLE: Record<string, string> = {
  index_drift: "A leg's venue index is >0.5% off the other venues' — closes when that index catches up",
  olive_iv: "Olive's AMM vol against a listed book",
  maker_quote: "One RFQ maker's quote — makers reprice after fills",
  book_outlier: 'A book quote far from its own mark — check it is still there',
  book_gap: 'Cross-venue order books',
};

function minutes(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 120 ? `${m} min` : `${(m / 60).toFixed(1)} h`;
}

/** An open run at its current clip, an ended one at its peak; null for runs saved before peaks kept their size (the last size would overstate them). */
function runFit(r: LastingRunView, cash: number, ended: boolean): CashFit | null {
  if (ended && r.peakSize === undefined) return null;
  return fitToCash(
    ended
      ? { size: r.peakSize, totalUsdc: r.peakHonestUsdc, capitalPerContractUsdc: r.peakCapitalPerContractUsdc, orderFeesUsdc: r.orderFeesUsdc }
      : { size: r.size, totalUsdc: r.honestUsdc, capitalPerContractUsdc: r.capitalPerContractUsdc, orderFeesUsdc: r.orderFeesUsdc },
    cash,
  );
}

const PER_1000_TITLE =
  "Profit after fees on $1,000 of the capital this gap ties up, or on the whole gap when it needs less. Open gaps use the current size and price, ended ones their peak.";

function Per1000({ fit }: { fit: CashFit | null }) {
  if (!fit) return <span className="muted">–</span>;
  return <span className={fit.totalUsdc > 0 ? 'mono' : 'mono muted'} title={PER_1000_TITLE}>{usd(fit.totalUsdc, 2)}</span>;
}

function byCash<T extends LastingRunView>(runs: T[], cash: number | null, ended: boolean): T[] {
  if (cash == null) return runs;
  const pays = (r: T) => runFit(r, cash, ended)?.totalUsdc ?? -Infinity;
  return [...runs].sort((a, b) => pays(b) - pays(a));
}

function Row({ r, now, ended, cash, onSelect }: { cash: number | null; r: LastingRunView; now: number; ended?: number; onSelect: (pairKey: string) => void }) {
  return (
    <tr className="clickable" onClick={() => onSelect(r.pairKey)}>
      <td className="mono">{r.pairKey}</td>
      <td>{venueLabel(r.buyVenue)} → {venueLabel(r.sellVenue)}</td>
      <td><span className="chip warn" title={KIND_TITLE[r.kind]}>{KIND_LABEL[r.kind] ?? r.kind}</span></td>
      <td className="num">{minutes((ended ?? r.lastSeenTs) - r.startTs)}</td>
      <td className="num">{ended ? `${minutes(now - ended)} ago` : usd(r.honestUsdc, 0)}</td>
      <td className="num pos-val">{usd(r.peakHonestUsdc, 0)}</td>
      <td className="num"><Per1000 fit={runFit(r, 1000, ended != null)} /></td>
      {cash != null && <td className="num"><CashFitValue fit={runFit(r, cash, ended != null)} /></td>}
      <td className="num">
        {r.netPerContractUsdc != null ? usd(r.netPerContractUsdc, 2) : '–'} × {fmtSize(r.size)}
        {r.closingRiskUsdc != null && r.closingRiskUsdc >= 0.005 && (
          <span className={r.netPerContractUsdc != null && r.closingRiskUsdc > r.netPerContractUsdc ? 'neg-val small' : 'muted small'} title="Closing-price risk per contract: the two venues take their closing price differently, so at expiry the legs can pay about this much apart, either way"> ±{usd(r.closingRiskUsdc, 2)}</span>
        )}
      </td>
      <td className="num" title="Runs on this route that lasted, in the last 24 h (this one included)">{r.recurrence ? (r.recurrence > 1 ? `↻ ${r.recurrence}` : '1') : '–'}</td>
    </tr>
  );
}

/**
 * Gaps that stayed open (lastingWatch.ts, row 110): headline-tier venue pairs open for the configured
 * minutes at the configured peak, flicker-joined, labelled by what caused them — the ⏳ LASTING GAP notices.
 */
export function LastingPanel({ onSelect }: { onSelect: (pairKey: string) => void }) {
  const [data, setData] = useState<LastingResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      fetchLasting()
        .then((d) => live && (setData(d), setError(null)))
        .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    void load();
    const t = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  const cash = useCash();
  const now = Date.now();
  const t = data?.thresholds;
  return (
    <div className="parity lasting">
      <p className="muted small">
        Gaps that stayed open rather than flashing: a clean, executable venue pair open for
        {t ? ` ${Math.round(t.minMs / 60_000)}+ min peaking at ${usd(t.minUsdc, 0)}+` : ' a while'}, short absences joined
        {t ? ` (≤ ${Math.round(t.joinMs / 1000)} s)` : ''}. Labelled by what the flags say caused them.
        {t?.minPer1000Usdc
          ? ` Smaller gaps worth ${usd(t.minNowUsdc ?? 0, 0)}+ are listed too when they pay ${usd(t.minPer1000Usdc, 2)}+ per $1,000 of capital. Alerts go only to gaps paying that much right now: one message per event`
          : ' Alerts: one message per event'}
        {t?.realertMs ? ` every ${Math.round(t.realertMs / 60_000)} min` : ''}, sooner only for a row paying twice the best one sent. Every run is listed here.
      </p>
      {error && <p className="muted">Could not load: {error}</p>}
      {data && (
        <>
          <h3>Open now ({data.open.length})</h3>
          {data.open.length === 0 ? (
            <p className="muted small">Nothing has lasted that long right now.</p>
          ) : (
            <div className="table-wrap"><table>
              <thead><tr><th>Contract</th><th>Route</th><th>Cause</th><th className="num">Open for</th><th className="num">Now</th><th className="num">Peak</th><th className="num" title={PER_1000_TITLE}>Per $1,000</th>{cash != null && <th className="num">With my cash</th>}<th className="num">Net/ctr × size</th><th className="num">Runs 24 h</th></tr></thead>
              <tbody>{byCash(data.open, cash, false).map((r) => <Row key={r.key} r={r} now={now} cash={cash} onSelect={onSelect} />)}</tbody>
            </table></div>
          )}
          <h3>Ended, last 24 h ({data.ended.length})</h3>
          {data.ended.length === 0 ? (
            <p className="muted small">None yet.</p>
          ) : (
            <div className="table-wrap"><table>
              <thead><tr><th>Contract</th><th>Route</th><th>Cause</th><th className="num">Lasted</th><th className="num">Ended</th><th className="num">Peak</th><th className="num" title={PER_1000_TITLE}>Per $1,000</th>{cash != null && <th className="num">With my cash</th>}<th className="num">Net/ctr × size</th><th className="num">Runs 24 h</th></tr></thead>
              <tbody>{byCash(data.ended, cash, true).slice(0, 100).map((r) => <Row key={`${r.key}|${r.startTs}`} r={r} now={now} cash={cash} ended={r.endedTs} onSelect={onSelect} />)}</tbody>
            </table></div>
          )}
        </>
      )}
    </div>
  );
}
