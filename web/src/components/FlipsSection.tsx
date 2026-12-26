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
        expiry. The RFQ price is estimated from recent RFQ fills on that contract, not quoted. The first leg is an option you buy: if the
        second leg falls through, you still hold it.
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
            <th className="num" title="After both legs' fees, at the estimated RFQ price">Net</th>
            <th className="num" title="Premium paid for the first leg, tied up until the second">Cash needed</th>{cash != null && <th className="num">With my cash</th>}<th>Also</th>
          </tr></thead>
          <tbody>
            {data.flips.map((f) => {
              const book = `${num(f.bookPrice, 3)} × ${fmtSize(f.size)}`;
              return (
                <tr key={`${f.pairKey}|${f.direction}`} className="clickable" onClick={() => onSelect(f.pairKey)}>
                  <td className="mono">{f.pairKey}</td>
                  <td>{f.direction === 'sell_book' ? 'Buy by RFQ' : `Buy the ask ${book}`}</td>
                  <td>{f.direction === 'sell_book' ? `Sell to the bid ${book}` : 'Sell by RFQ'}</td>
                  <td className="num">{num(f.mark, 3)}</td>
                  <td className="num pos-val">{num(f.priceToBeat, 3)}</td>
                  <td>{num(f.rfqPriceEst, 3)} <span className="muted small">({evidence(f)})</span></td>
                  <td className="num">{usd(f.totalNetUsdc, f.totalNetUsdc < 100 ? 2 : 0)}</td>
                  <td className="num">{usd(f.cashUsdc, 0)}</td>
                  {cash != null && (
                    <td className="num">
                      <CashFitValue fit={fitToCash({ size: f.size, totalUsdc: f.totalNetUsdc, capitalPerContractUsdc: f.cashUsdc / f.size, orderFeesUsdc: f.orderFeesUsdc }, cash)} />
                    </td>
                  )}
                  <td>
                    {f.markDisagrees && <span className="chip warn" title={`The other venues mark it at ${num(f.othersMark, 3)}: Derive's own mark may be what is off, so this is not alerted`}>mark off?</span>}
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
