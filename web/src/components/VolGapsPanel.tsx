import { useEffect, useState } from 'react';
import { fetchListingWatch, type ListingWatchResponse, type VolGap } from '../api';
import { ago, fmtSize, num, usd } from '../format';
import { venueLabel } from '../venues';

const expiryUtc = (ts: number): string => new Date(ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

/**
 * The listing watcher's vol gaps: on one shared expiry, one venue's bids above another's asks.
 * Only contracts still positive after both venues' fees count toward the notice thresholds;
 * the rest are shown muted. Informational: single-maker books and the like never reach the KPI.
 */
export function VolGapsPanel({ onSelect }: { onSelect: (pairKey: string) => void }) {
  const [all, setAll] = useState(false);
  const [data, setData] = useState<ListingWatchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const load = () =>
      fetchListingWatch(all)
        .then((d) => live && (setData(d), setError(null)))
        .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    void load();
    const t = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [all]);

  const t = data?.thresholds;
  const gaps = data?.gaps ?? [];
  return (
    <div className="parity volgaps">
      <p className="muted small">
        On one shared expiry, the sell venue's bid is above the buy venue's ask: buy on one, sell the same contract on the other, both settle together.
        After fees = both venues' taker fees per contract; the total also takes each venue's per-order fee once, at the smaller shown size.
        {t && <> A notice needs {t.minStrikes}+ strikes that still pay after fees, a median gap of {Math.round(t.minVolGap * 100)}+ vols and {Math.round(t.minCrossPct * 100)}%+ of the ask.</>}
        {' '}Informational — flags such as single maker keep these out of the headline.
      </p>
      <label className="small">
        <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> show every crossing, not only those passing the notice thresholds
      </label>
      {error && <p className="muted">Could not load: {error}</p>}
      {data?.disabled && <p className="muted">The listing watcher is off (LISTING_WATCH).</p>}
      {data && !data.disabled && gaps.length === 0 && (
        <p className="muted">No {all ? 'crossing quotes' : 'vol gaps passing the thresholds'} right now · last cycle {ago(data.lastCycleAt ?? null)}.</p>
      )}
      {gaps.map((g) => <GapCard key={g.key} g={g} onSelect={onSelect} />)}
    </div>
  );
}

function GapCard({ g, onSelect }: { g: VolGap; onSelect: (pairKey: string) => void }) {
  const unpaid = g.crossingBeforeFees - g.crossing;
  return (
    <div className="volgap">
      <h3>
        {g.underlying} · {expiryUtc(g.expiryTs)} · buy {venueLabel(g.buyVenue)} / sell {venueLabel(g.sellVenue)}
      </h3>
      <p className="small">
        {g.crossing}/{g.compared} near-money strikes cross after fees{unpaid > 0 ? ` (+${unpaid} only before fees)` : ''} · median {Math.round(g.medianVolGap * 100)} vols,
        {' '}{Math.round(g.medianCrossPct * 100)}% of the ask ·{' '}
        {g.contracts.some((c) => c.paysAfterFees && c.netUsd != null) ? (
          <><span className="pos-val">{usd(g.sumNetUsd)}</span> after fees at the shown sizes</>
        ) : g.crossing > 0 ? (
          'size not shown on one side'
        ) : (
          'nothing pays after fees'
        )}{' '}
        · spot {g.spot}
        {g.flags.map((f) => <span key={f} className="chip warn" style={{ marginLeft: 6 }}>{f}</span>)}
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Contract</th><th className="num">Buy ({venueLabel(g.buyVenue)} ask)</th><th className="num">Sell ({venueLabel(g.sellVenue)} bid)</th>
              <th className="num">Vols</th><th className="num">Cross / ctr</th><th className="num">After fees / ctr</th><th className="num">Size</th><th className="num">After fees</th>
            </tr>
          </thead>
          <tbody>
            {g.contracts.map((c) => (
              <tr key={c.pairKey} className={c.paysAfterFees ? 'clickable' : 'clickable muted'} onClick={() => onSelect(c.pairKey)} title="Open the contract's detail">
                <td className="mono">{num(c.strike, Number.isInteger(c.strike) ? 0 : 2)} {c.kind === 'call' ? 'C' : 'P'}</td>
                <td className="num mono">{num(c.ask, 4)} × {fmtSize(c.askSize)}</td>
                <td className="num mono">{num(c.bid, 4)} × {fmtSize(c.bidSize)}</td>
                <td className="num mono">{Math.round(c.ivAsk * 100)} → {Math.round(c.ivBid * 100)}</td>
                <td className="num mono">{usd(c.crossUsd, 3)}</td>
                <td className={`num mono ${c.netPerContractUsd > 0 ? 'pos-val' : 'neg-val'}`}>{usd(c.netPerContractUsd, 3)}</td>
                <td className="num mono">{fmtSize(c.size)}</td>
                <td className={`num mono ${(c.netUsd ?? 0) > 0 ? 'pos-val' : 'neg-val'}`}>{c.netUsd == null ? 'size ?' : usd(c.netUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
