import { useEffect, useState } from 'react';
import { RFQ_SPECS, VENUE_ORDER, type RfqCandidate, type RfqPrintSummary } from '@options-arb/shared';
import { fetchRfqCandidates, fetchRfqPrints, type RfqPrintsResponse } from '../api';
import { fmtSize, num, usd } from '../format';
import { venueLabel } from '../venues';
import { FlipsSection } from './FlipsSection';

const SIZE_KEY = 'options-arb.rfqSize';

function minimum(c: RfqCandidate): string {
  const parts = [c.minContracts != null ? `${fmtSize(c.minContracts)} ctr` : null, c.minNotionalUsd != null ? `${usd(c.minNotionalUsd, 0)} notional` : null].filter(Boolean);
  return parts.length > 0 ? parts.join(' / ') : 'none stated';
}

function pct(v: number | null | undefined): string {
  return v == null ? '–' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
}

function ago(ts: number, now: number): string {
  const m = Math.max(0, Math.round((now - ts) / 60_000));
  return m < 90 ? `${m} min ago` : `${(m / 60).toFixed(1)} h ago`;
}

/** Requester fills vs mark on that venue and underlying, the side the candidate would request. */
function fillsNote(s: RfqPrintSummary | undefined, side: 'buy' | 'sell'): string {
  if (!s) return '–';
  const n = side === 'buy' ? s.buys : s.sells;
  const med = side === 'buy' ? s.medianBuyVsMark : s.medianSellVsMark;
  return med == null ? (n > 0 ? `${n} fills, no mark` : '–') : `${pct(med)} (${n})`;
}

/**
 * Manual-RFQ helper (rfqCandidates.ts, row 125): a leg to RFQ on one venue against a leg on another venue's screen,
 * with the price the RFQ has to beat. Priced as if a maker filled at the RFQ venue's mark — the app sends nothing.
 */
export function RfqPanel({ underlying, onSelect }: { underlying: string; onSelect: (pairKey: string) => void }) {
  const [size, setSize] = useState<number>(() => Number(localStorage.getItem(SIZE_KEY)) || 10);
  const [onlyMeets, setOnlyMeets] = useState(false);
  const [data, setData] = useState<{ ts: number | null; candidates: RfqCandidate[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prints, setPrints] = useState<RfqPrintsResponse | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => fetchRfqPrints(underlying).then((d) => live && setPrints(d)).catch(() => {});
    void load();
    const t = setInterval(load, 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [underlying]);
  const summaryFor = (venue: string) => prints?.summary.find((s) => s.venue === venue && s.underlying === underlying);
  const now = Date.now();
  useEffect(() => {
    let live = true;
    const load = () =>
      fetchRfqCandidates(underlying, size)
        .then((d) => live && (setData(d), setError(null)))
        .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    void load();
    const t = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [underlying, size]);
  const rows = (data?.candidates ?? []).filter((c) => !onlyMeets || c.meetsMinimum !== false);
  return (
    <div className="parity rfq">
      <FlipsSection onSelect={onSelect} />
      <p className="muted small">
        Prices to beat if a maker fills at the venue's mark — not quotes. Each row is one leg on another venue's screen (executable
        now, after its fee) and one leg to request on an RFQ venue. A maker's answer at or better than <b>Price to beat</b> nets
        the trade after both fees and the capital drag. Send the RFQ on the venue yourself; request only when you would trade.
      </p>
      <div className="controls">
        <label>
          Size (contracts){' '}
          <input
            type="number"
            min={0.001}
            step="any"
            value={size}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (v > 0) {
                setSize(v);
                localStorage.setItem(SIZE_KEY, String(v));
              }
            }}
            style={{ width: '6em' }}
          />
        </label>{' '}
        <label>
          <input type="checkbox" checked={onlyMeets} onChange={(e) => setOnlyMeets(e.target.checked)} /> hide rows below the venue's RFQ minimum
        </label>
      </div>
      {error && <p className="muted">Could not load: {error}</p>}
      {data && rows.length === 0 && <p className="muted small">No {underlying} contract where an RFQ at mark would clear right now.</p>}
      {rows.length > 0 && (
        <div className="table-wrap"><table>
          <thead><tr>
            <th>Contract</th><th>RFQ</th><th>Screen leg</th><th className="num">RFQ venue bid / ask · mark</th>
            <th className="num" title="Buy: the most to pay. Sell: the least to take.">Price to beat</th>
            <th className="num" title="How far the price to beat sits from the RFQ venue's mark, in your favour">Room vs mark</th>
            <th className="num" title="Median of requesters' RFQ fills on that venue and underlying, last 24 h, the same side: + paid over mark, − sold under (fills)">Fills vs mark</th>
            <th className="num">Net/ctr at mark × size</th><th className="num">Capital/ctr</th><th>RFQ minimum</th><th>Why RFQ</th>
          </tr></thead>
          <tbody>
            {rows.map((c) => (
              <tr key={`${c.pairKey}|${c.rfqVenue}|${c.rfqSide}|${c.screenVenue}`} className="clickable" onClick={() => onSelect(c.pairKey)} title={`Access: ${c.access}`}>
                <td className="mono">{c.pairKey}</td>
                <td>{c.rfqSide === 'buy' ? 'Buy' : 'Sell'} on {venueLabel(c.rfqVenue)}</td>
                <td>{c.rfqSide === 'buy' ? 'Sell' : 'Buy'} {venueLabel(c.screenVenue)} @ {num(c.screenPrice, 3)} × {c.screenSize != null ? fmtSize(c.screenSize) : '?'}</td>
                <td className="num">{num(c.rfqBid, 3)} / {num(c.rfqAsk, 3)} · {num(c.rfqMark, 3)}</td>
                <td className="num pos-val">{num(c.priceToBeat, 3)}</td>
                <td className="num">{usd(c.roomVsMarkUsdc, 3)}</td>
                <td className="num">{fillsNote(summaryFor(c.rfqVenue), c.rfqSide)}</td>
                <td className="num">{usd(c.netAtMarkUsdc, 3)} × {fmtSize(c.tradeSize)} = {usd(c.totalNetAtMarkUsdc, Math.abs(c.totalNetAtMarkUsdc) < 100 ? 2 : 0)}</td>
                <td className="num">{usd(c.capitalUsdc, 0)}</td>
                <td className={c.meetsMinimum === false ? 'neg-val' : ''}>{c.meetsMinimum === false ? '✗ ' : c.meetsMinimum ? '✓ ' : ''}{minimum(c)}</td>
                <td title={c.reason === 'size' ? "The venue's screen clears, but for less size than the other leg" : "The venue's screen price does not clear; a fill near mark would"}>
                  {c.reason === 'size' ? 'more size' : 'better price'}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      <h3>RFQ venues</h3>
      <div className="table-wrap"><table>
        <thead><tr><th>Venue</th><th>Minimum ({underlying})</th><th>RFQ taker fee</th><th>Access</th><th title="Public RFQ / block fills in the last 24 h for this underlying; median of requester buys / sells vs the venue's mark">{underlying} RFQ fills 24 h</th></tr></thead>
        <tbody>
          {VENUE_ORDER.filter((v) => RFQ_SPECS[v]).map((v) => {
            const s = RFQ_SPECS[v]!;
            const min = s.minContracts(underlying);
            return (
              <tr key={v}>
                <td>{venueLabel(v)}</td>
                <td>{[min != null ? `${fmtSize(min)} contracts` : null, s.minNotionalUsd != null ? `${usd(s.minNotionalUsd, 0)} notional` : null].filter(Boolean).join(' / ') || 'none stated'}</td>
                <td>{s.takerFee === 'zero' ? '0%' : 'as the book (stand-in)'}</td>
                <td>{s.access}</td>
                <td>{(() => {
                  const f = summaryFor(v);
                  if (!f) return v === 'derive' || v === 'okx' ? 'none' : 'no public feed';
                  return `${f.count} · buys ${pct(f.medianBuyVsMark)} · sells ${pct(f.medianSellVsMark)}`;
                })()}</td>
              </tr>
            );
          })}
        </tbody>
      </table></div>
      <h3>Recent {underlying} RFQ fills</h3>
      <p className="muted small">
        Public, anonymous fills (Derive RFQs, OKX blocks), the requester's side. Derive gives the mark at the fill; OKX does not, and its
        coin prices are shown × spot when read.{prints && typeof prints.lastError === 'object' && (prints.lastError.derive || prints.lastError.okx)
          ? ` Last read failed: ${[prints.lastError.derive && `Derive ${prints.lastError.derive}`, prints.lastError.okx && `OKX ${prints.lastError.okx}`].filter(Boolean).join('; ')}.`
          : ''}
      </p>
      {prints && prints.prints.length === 0 ? (
        <p className="muted small">No {underlying} RFQ fills in the last 24 h{prints.lastPollAt == null ? ' (first read pending)' : ''}.</p>
      ) : prints ? (
        <div className="table-wrap"><table>
          <thead><tr><th>When</th><th>Venue</th><th>Instrument</th><th>Side</th><th className="num">Price</th><th className="num">Mark</th><th className="num">vs mark</th><th className="num">Size</th><th>Legs</th></tr></thead>
          <tbody>
            {prints.prints.slice(0, 30).map((p, i) => (
              <tr key={`${p.venue}|${p.instrumentId}|${p.ts}|${i}`} className={p.pairKey ? 'clickable' : ''} onClick={() => p.pairKey && onSelect(p.pairKey)}>
                <td>{ago(p.ts, now)}</td>
                <td>{venueLabel(p.venue)}</td>
                <td className="mono">{p.instrumentId}</td>
                <td>{p.side}</td>
                <td className="num">{num(p.price, 3)}</td>
                <td className="num">{num(p.mark, 3)}</td>
                <td className="num">{pct(p.vsMark)}</td>
                <td className="num">{p.size != null ? fmtSize(p.size) : '?'}</td>
                <td>{p.legs}{p.strategy ? ` · ${p.strategy.toLowerCase().replace(/_/g, ' ')}` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      ) : null}
    </div>
  );
}
