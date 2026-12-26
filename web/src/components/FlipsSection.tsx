import { useEffect, useState } from 'react';
import { fitToCash, type RfqFlip } from '@options-arb/shared';
import { fetchRfqFlips } from '../api';
import { fmtSize, num, usd } from '../format';
import { venueLabel } from '../venues';
import { useCash } from '../cash';
import { CashFitValue } from './CashFit';

function evidence(f: RfqFlip): string {
  const pct = `${f.rfqPriceEst >= f.mark ? '+' : '−'}${Math.abs((f.rfqPriceEst / f.mark - 1) * 100).toFixed(0)}% vs mark`;
  if (f.evidence === 'rough') return `${pct}, a guess${f.evidenceRead ? '' : ' (fills not read yet)'}`;
  const h = f.lastFillTs != null ? (Date.now() - f.lastFillTs) / 3_600_000 : null;
  return `${pct}, worst of ${f.fills} fill${f.fills === 1 ? '' : 's'}${h != null ? `, last ${h.toFixed(1)} h ago` : ''}`;
}

/** Why a flip is not alerted, as a chip: short label, then the detail. */
function weakness(f: RfqFlip): { label: string; title: string }[] {
  return f.weak.map((w) => {
    switch (w) {
      case 'few_fills':
        return { label: 'few fills', title: `${f.fills} single-leg RFQ fill${f.fills === 1 ? '' : 's'} on this contract and side in 48 h; an alert needs 2` };
      case 'other_mark':
        return { label: `${venueLabel(f.otherMark!.venue)} disagrees`, title: `${venueLabel(f.otherMark!.venue)} marks it at ${num(f.otherMark!.mark, 3)}: at that value the order is no bargain` };
      case 'neighbours':
        return { label: 'mark off?', title: `${f.neighbours.past} of ${f.neighbours.quoted} nearby strikes on Derive are past their mark too, so the mark is probably what is off` };
      case 'small_size':
        return { label: 'small', title: `Makers filled only ${fmtSize(f.testedSize)} of this in 48 h: too little profit at that size to alert` };
    }
  });
}

/** Book orders on Derive far off their mark, whose other side could be done by RFQ on Derive (rfqFlips.ts, row 128). */
export function FlipsSection({ onSelect }: { onSelect: (pairKey: string) => void }) {
  const [data, setData] = useState<{ ts: number | null; flips: RfqFlip[]; lastError: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cash = useCash();
  useEffect(() => {
    let live = true;
    const load = () =>
      fetchRfqFlips()
        .then((d) => live && (setData(d), setError(null)))
        .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    void load();
    const t = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  return (
    <>
      <h3>Flips on Derive, every underlying</h3>
      <p className="muted small">
        A book order far off its mark, with the other side done by RFQ on Derive too, so the position closes at once and no cash is locked to
        expiry. The RFQ price is estimated from recent RFQ fills on that contract, not quoted: get the RFQ quote first. The first leg is an option
        you buy, so if the second falls through you still hold it. Grey rows are weak, for the reasons shown, and are never alerted.
      </p>
      {error && <p className="muted">Could not load: {error}</p>}
      {data?.lastError && <p className="muted small">{data.lastError === 'disabled' ? 'Off (RFQ_PRINTS=false).' : `Last fills read failed: ${data.lastError}`}</p>}
      {data && data.flips.length === 0 && <p className="muted small">None right now. These are rare.</p>}
      {data && data.flips.length > 0 && (
        <div className="table-wrap"><table>
          <thead><tr>
            <th>Contract</th><th>First</th><th>Then</th><th className="num">Mark</th>
            <th className="num" title="Buying by RFQ: the most to pay. Selling by RFQ: the least to take.">RFQ price to beat</th>
            <th title="What an RFQ might fill at, and why">Estimated RFQ price</th>
            <th className="num" title="After both legs' fees at the estimated RFQ price, on the size makers filled by RFQ in the last 48 h. In brackets: the whole order">Net on tested size</th>
            <th className="num" title="Premium paid for the first leg, tied up until the second">Cash needed</th>{cash != null && <th className="num">With my cash</th>}<th>Also</th>
          </tr></thead>
          <tbody>
            {data.flips.map((f) => {
              const book = `${num(f.bookPrice, 3)} × ${fmtSize(f.size)}`;
              return (
                <tr key={`${f.pairKey}|${f.direction}`} className={`clickable${f.weak.length > 0 ? ' muted' : ''}`} onClick={() => onSelect(f.pairKey)}>
                  <td>
                    <span className="mono">{f.pairKey}</span>
                    {f.weak.length > 0 && (
                      <div className="flip-weak">
                        {weakness(f).map((w) => <span key={w.label} className="chip warn" title={w.title}>{w.label}</span>)}
                      </div>
                    )}
                  </td>
                  <td>{f.direction === 'sell_book' ? 'Buy by RFQ' : `Buy the ask ${book}`}</td>
                  <td>{f.direction === 'sell_book' ? `Sell to the bid ${book}` : 'Sell by RFQ'}</td>
                  <td className="num">{num(f.mark, 3)}</td>
                  <td className={f.weak.length > 0 ? 'num' : 'num pos-val'}>{num(f.priceToBeat, 3)}</td>
                  <td>{num(f.rfqPriceEst, 3)} <span className="muted small">({evidence(f)})</span></td>
                  <td className="num">
                    {f.testedNetUsdc != null ? <>{usd(f.testedNetUsdc, Math.abs(f.testedNetUsdc) < 100 ? 2 : 0)} · {fmtSize(f.testedSize)}</> : '–'}
                    <span className="muted small"> ({usd(f.totalNetUsdc, 0)})</span>
                  </td>
                  <td className="num">{usd(f.cashUsdc, 0)}</td>
                  {cash != null && (
                    <td className="num">
                      <CashFitValue fit={fitToCash({ size: f.testedSize, totalUsdc: f.testedNetUsdc, capitalPerContractUsdc: f.cashUsdc / f.size, orderFeesUsdc: f.orderFeesUsdc }, cash)} />
                    </td>
                  )}
                  <td>
                    {f.hedge && <span className="muted small" title="The same contract on another venue, after its fee: a hedge held to expiry instead"> {venueLabel(f.hedge.venue)} {num(f.hedge.priceEff, 3)}</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table></div>
      )}
      <h3>RFQ against another venue's screen</h3>
    </>
  );
}
