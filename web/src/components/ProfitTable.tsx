import { useEffect, useMemo, useState } from 'react';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type SortingState,
} from '@tanstack/react-table';
import { closingRiskUsdc, honestClipSize, honestTotalNetUsdc, isHeadlineProfitable, isTwoLegExecutable, maxAdditionalContracts, MS_PER_YEAR, signalCashFit, type MatchRowLite, type Signal } from '@options-arb/shared';
import { directionLabel } from '../venues';
import { daysTo, expiryLabel, fmtSize } from '../format';
import { useCash } from '../cash';
import { CashFitValue } from './CashFit';
import { pricedUnderlying, useHypercallAccount, type AccountState } from '../hypercallAccount';

/** Capital the row ties up at its executable size (per-contract capital × size), USDC. */
const capitalAtSize = (s: Signal | null | undefined): number | null =>
  s?.capitalUsdc != null && s.maxExecutableSize != null && s.maxExecutableSize > 0 ? s.capitalUsdc * s.maxExecutableSize : null;

/** What the venues' different closing prices could add or take at the row's size, USDC; null when they settle alike. */
const closingRiskAtSize = (r: { underlying: string; signal?: Signal }): number | null => {
  const s = r.signal;
  const size = s && honestClipSize(s);
  const per = s ? closingRiskUsdc(s, r.underlying) : null;
  return per != null && size != null && size > 0 ? per * size : null;
};

const col = createColumnHelper<MatchRowLite & { signal?: Signal }>();

export type ShowPreset = 'profitable' | 'opportunities' | 'all';

/** Classify a row for the profit-first presets. */
export function rowClass(row: { signal?: Signal }): 'profitable' | 'opportunity' | 'noise' {
  const s = row.signal;
  if (!s) return 'noise';
  if (isHeadlineProfitable(s)) return 'profitable';
  if (s.isOpportunity) return 'opportunity';
  return 'noise';
}

function DirectionBadge({ signal }: { signal?: Signal }) {
  if (!signal?.buyVenue || !signal.sellVenue) return <span className="muted">–</span>;
  const exec = isTwoLegExecutable(signal);
  return (
    <span className={exec ? 'chip ok' : 'chip warn'} title={exec ? `${directionLabel(signal)} — both legs executable` : `${directionLabel(signal)} — shorting there is an LP role, not executable as a user`}>
      {exec ? '2-LEG' : 'LP-ONLY'}
    </span>
  );
}

/**
 * Contracts of each profitable Hypercall-sell row the owner's Hypercall account can still open (portfolio
 * margin, stacked on its book), capped at the book size, in 0.01 steps. Hypercall margins the short alone —
 * the hedge sits on another venue. Null when no account is loaded, it is not portfolio-margined, or it holds
 * perps on this underlying (the model does not move them) — as in the drawer's calculator.
 */
export function fitsByPair(account: AccountState, underlying: string | undefined, rows: Array<MatchRowLite & { signal?: Signal }>, now: number): Map<string, number> | null {
  if (!underlying || account.account?.mode !== 'portfolio') return null;
  const priced = pricedUnderlying(account, underlying, now);
  if (!priced || priced.others.length > 0) return null;
  const out = new Map<string, number>();
  for (const r of rows) {
    const s = r.signal;
    if (!s || s.sellVenue !== 'hypercall' || s.exitPriceUsdc == null || !((s.netAfterCapitalUsdc ?? 0) > 0)) continue;
    const vol = r.venues.hypercall?.iv ?? null;
    const tauYears = (r.expiryTs - now) / MS_PER_YEAR;
    if (vol == null || !(vol > 0) || !(tauYears > 0)) continue;
    const leg = { kind: r.kind, strike: r.strike, tauYears, vol };
    const input = { ...priced.input, sigmaVol: vol, sigmaTau: tauYears };
    out.set(r.pairKey, maxAdditionalContracts(input, leg, 'sell', s.exitPriceUsdc, s.maxExecutableSize ?? 1_000_000, 0.01));
  }
  return out;
}

function RiskIcon({ signal }: { signal?: Signal }) {
  const flags = (signal?.flags ?? []).filter((f) => f !== 'amm_pool_depth_unknown');
  if (flags.length === 0) return <span className="muted">✓</span>;
  const bad = flags.includes('price_distortion');
  return (
    <span className={bad ? 'risk bad' : 'risk warn'} title={flags.join(' · ')}>
      {bad ? '⚠⚠' : '⚠'}
    </span>
  );
}

export function ProfitTable({
  rows,
  signalsByPair,
  preset,
  onSelect,
}: {
  rows: MatchRowLite[];
  signalsByPair: Map<string, Signal>;
  preset: ShowPreset;
  onSelect: (pairKey: string) => void;
}) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'total', desc: true }]);
  const [showHidden, setShowHidden] = useState(false);
  // With an amount set the table ranks by what that cash earns; cleared, by the full clip again.
  const cash = useCash();
  const hasCash = cash != null;
  useEffect(() => setSorting([{ id: hasCash ? 'cash' : 'total', desc: true }]), [hasCash]);

  const data = useMemo(() => {
    const enriched = rows.map((r) => ({ ...r, signal: signalsByPair.get(r.pairKey) }));
    if (preset === 'all' || showHidden) return enriched;
    return enriched.filter((r) => (preset === 'profitable' ? rowClass(r) === 'profitable' : rowClass(r) !== 'noise'));
  }, [rows, signalsByPair, preset, showHidden]);

  const underlying = rows[0]?.underlying;
  const account = useHypercallAccount(underlying);
  const fits = useMemo(() => fitsByPair(account, underlying, data, Date.now()), [account, underlying, data]);

  const hiddenCount = useMemo(() => {
    const enriched = rows.map((r) => ({ ...r, signal: signalsByPair.get(r.pairKey) }));
    return enriched.filter((r) => rowClass(r) === 'noise').length;
  }, [rows, signalsByPair]);

  const columns = useMemo(
    () => [
      // Sort chronologically by expiry while rendering the full contract label.
      col.accessor('expiryTs', {
        header: 'Contract',
        cell: (c) => (
          <div>
            <div className="contract">
              <span className="sym">{c.row.original.underlying}</span>{' '}
              {c.row.original.strike.toLocaleString()}{' '}
              <span className={c.row.original.kind === 'call' ? 'k-c' : 'k-p'}>{c.row.original.kind === 'call' ? 'C' : 'P'}</span>
            </div>
            <div className="sub">
              {expiryLabel(c.row.original.expiryDate)} · {daysTo(c.row.original.expiryTs)}
            </div>
          </div>
        ),
      }),
      col.display({
        id: 'direction',
        header: 'Legs',
        cell: (c) => <DirectionBadge signal={c.row.original.signal} />,
      }),
      col.accessor((r) => r.signal?.ivSpreadVols ?? -Infinity, {
        id: 'spread',
        header: 'Spread',
        cell: (c) => {
          const v = c.row.original.signal?.ivSpreadVols;
          if (v == null) return <span className="muted">–</span>;
          return <span className={`mono ${v >= 0 ? 'pos' : 'neg'}`}>{v > 0 ? '+' : ''}{v.toFixed(1)}</span>;
        },
      }),
      col.accessor((r) => r.signal?.netAfterCapitalUsdc ?? -Infinity, {
        id: 'net',
        header: 'Net $/ctr',
        cell: (c) => {
          const v = c.row.original.signal?.netAfterCapitalUsdc;
          if (v == null) return <span className="muted">–</span>;
          return <span className={`mono ${v >= 0 ? 'pos' : 'neg'}`}>{v >= 0 ? '+' : ''}{v.toFixed(2)}</span>;
        },
      }),
      col.accessor((r) => r.signal?.maxExecutableSize ?? -1, {
        id: 'size',
        header: 'Size',
        cell: (c) => <span className="mono">{fmtSize(c.row.original.signal?.maxExecutableSize)}</span>,
      }),
      ...(fits
        ? [
            col.accessor((r) => fits.get(r.pairKey) ?? -1, {
              id: 'fits',
              header: 'Fits',
              cell: (c) => {
                const n = fits.get(c.row.original.pairKey);
                const net = c.row.original.signal?.netAfterCapitalUsdc;
                if (n == null) return <span className="muted">–</span>;
                return (
                  <span className="mono" title="Contracts your Hypercall account can still sell here (its portfolio margin on your current book, capped at the book size) and the net they earn. The hedge leg needs capital on its own venue.">
                    {fmtSize(n)}
                    {net != null && <span className="muted small"> · {net * n >= 0 ? '+' : ''}{(net * n).toFixed(0)}</span>}
                  </span>
                );
              },
            }),
          ]
        : []),
      ...(cash != null
        ? [
            col.accessor((r) => (r.signal ? signalCashFit(r.signal, cash)?.totalUsdc : null) ?? -Infinity, {
              id: 'cash',
              header: 'With my cash',
              cell: (c) => {
                const s = c.row.original.signal;
                return <CashFitValue fit={s ? signalCashFit(s, cash) : null} />;
              },
            }),
          ]
        : []),
      col.accessor((r) => r.signal?.totalNetUsdc ?? -Infinity, {
        id: 'total',
        header: 'TOTAL $',
        cell: (c) => {
          const v = c.row.original.signal?.totalNetUsdc;
          if (v == null) return <span className="muted">–</span>;
          return (
            <span className={`total ${v >= 0 ? 'pos' : 'neg'}`} title="Estimated total profit after fees, capital drag, capped at executable/pool size — held to expiry">
              {v >= 0 ? '+' : ''}{v.toFixed(0)}
            </span>
          );
        },
      }),
      col.accessor((r) => closingRiskAtSize(r) ?? -1, {
        id: 'closing',
        header: 'Close risk',
        cell: (c) => {
          const v = closingRiskAtSize(c.row.original);
          if (v == null) return <span className="muted" title="Both venues average their closing price over the same window">–</span>;
          const total = c.row.original.signal ? honestTotalNetUsdc(c.row.original.signal) : null;
          const over = total != null && total > 0 && v > total;
          return (
            <span className={`mono ${over ? 'neg-val' : 'muted'}`} title={`The two venues take their closing price differently. If the option ends in the money, that can add or take about this much at the row's size${over ? ' — more than the profit shown' : ''}.`}>
              ±{v < 10 ? v.toFixed(1) : v.toFixed(0)}
            </span>
          );
        },
      }),
      col.accessor((r) => r.signal?.roiApyPct ?? -Infinity, {
        id: 'apy',
        header: 'APY',
        cell: (c) => {
          const v = c.row.original.signal?.roiApyPct;
          return <span className="mono">{v == null ? '–' : `${v > 0 ? '+' : ''}${v.toFixed(0)}%`}</span>;
        },
      }),
      col.accessor((r) => capitalAtSize(r.signal) ?? -1, {
        id: 'capital',
        header: 'Capital $',
        cell: (c) => {
          const v = capitalAtSize(c.row.original.signal);
          return (
            <span className="mono" title="Capital the pair ties up at the row's size: the long premium plus the short leg's initial margin (capped at full collateral). APY is the net on this, annualized.">
              {v == null ? '–' : v >= 10_000 ? `${(v / 1000).toFixed(0)}k` : v.toFixed(0)}
            </span>
          );
        },
      }),
      col.display({
        id: 'risk',
        header: '',
        cell: (c) => <RiskIcon signal={c.row.original.signal} />,
      }),
    ],
    [fits, cash],
  );

  const table = useReactTable({
    data,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  return (
    <div className="table-wrap">
      <table>
        <thead>
          {table.getHeaderGroups().map((hg) => (
            <tr key={hg.id}>
              {hg.headers.map((h) => (
                <th key={h.id} onClick={h.column.getToggleSortingHandler()} className="sortable">
                  {flexRender(h.column.columnDef.header, h.getContext())}
                  {{ asc: ' ↑', desc: ' ↓' }[h.column.getIsSorted() as string] ?? ''}
                </th>
              ))}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => {
            const cls = rowClass(row.original);
            return (
              <tr key={row.id} className={`clickable ${cls}`} onClick={() => onSelect(row.original.pairKey)}>
                {row.getVisibleCells().map((cell) => (
                  <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
                ))}
              </tr>
            );
          })}
          {table.getRowModel().rows.length === 0 && (
            <tr>
              <td colSpan={columns.length} className="muted" style={{ textAlign: 'center', padding: '28px' }}>
                {preset === 'profitable'
                  ? 'No profitable rows right now — every spread is negative after fees, capital drag, and pool capacity.'
                  : 'No rows for this filter.'}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {preset !== 'all' && hiddenCount > 0 && !showHidden && (
        <button className="show-hidden" onClick={() => setShowHidden(true)}>
          {hiddenCount} non-profitable rows hidden (LP-only · unprofitable · unmatched) — show
        </button>
      )}
      {showHidden && (
        <button className="show-hidden" onClick={() => setShowHidden(false)}>
          hide non-profitable rows
        </button>
      )}
    </div>
  );
}
