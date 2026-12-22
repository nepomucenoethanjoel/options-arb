import { useEffect, useMemo, useRef, useState } from 'react';
import {
  pairHeldLegs,
  pairValue,
  planHypercallUnderlying,
  positionAlerts,
  quoteForLeg,
  type HeldLeg,
  type HeldPair,
  type LiquidationWatch,
  type MatchRowLite,
  type PairValue,
  type PositionAlert,
  type PositionAlertThresholds,
} from '@options-arb/shared';
import { pricedUnderlying, useHypercallAccount } from './hypercallAccount';
import { useDeriveAccount } from './deriveAccount';

const POLL_MS = 15_000;
const THRESHOLDS_KEY = 'options-arb.positionAlerts';
const DEFAULT_THRESHOLDS: PositionAlertThresholds = { liqWithin: 0.15, captureAtLeast: 0.9 };

function readThresholds(): PositionAlertThresholds {
  try {
    const t = JSON.parse(globalThis.localStorage?.getItem(THRESHOLDS_KEY) ?? 'null') as Partial<PositionAlertThresholds> | null;
    return { ...DEFAULT_THRESHOLDS, ...(t ?? {}) };
  } catch {
    return DEFAULT_THRESHOLDS;
  }
}

/** The app's current lite rows for these held contracts, polled while used. */
function useHeldRows(instruments: string[]): MatchRowLite[] {
  const [rows, setRows] = useState<MatchRowLite[]>([]);
  const key = [...new Set(instruments)].sort().join(',');
  useEffect(() => {
    if (!key) {
      setRows([]);
      return;
    }
    let live = true;
    const load = async () => {
      try {
        const r = await fetch(`/api/held-rows?c=${encodeURIComponent(key)}`);
        if (r.ok && live) setRows(((await r.json()) as { rows: MatchRowLite[] }).rows);
      } catch {
        /* keep the last rows; the next poll retries */
      }
    };
    void load();
    const t = setInterval(load, POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [key]);
  return rows;
}

export interface PairView {
  pair: HeldPair;
  value: PairValue;
  liquidations: LiquidationWatch[];
}

export interface PositionMonitor {
  hasWallet: boolean;
  pairs: PairView[];
  unhedged: HeldLeg[];
  liquidations: LiquidationWatch[];
  alerts: PositionAlert[];
  thresholds: PositionAlertThresholds;
  setThresholds: (t: PositionAlertThresholds) => void;
}

/**
 * Both venues' option positions paired by contract, valued at the app's fee-adjusted quotes, with the
 * venues' liquidation levels. Alerts notify (browser Notification, when allowed) once per crossing while
 * this dashboard is open — nothing runs server-side.
 */
export function usePositionMonitor(now = Date.now()): PositionMonitor {
  const hc = useHypercallAccount();
  const dr = useDeriveAccount();
  const [thresholds, setT] = useState(readThresholds);
  const setThresholds = (t: PositionAlertThresholds) => {
    globalThis.localStorage?.setItem(THRESHOLDS_KEY, JSON.stringify(t));
    setT(t);
  };

  const legs = useMemo<HeldLeg[]>(() => {
    const out: HeldLeg[] = [];
    for (const p of hc.account?.positions ?? [])
      if (p.kind && p.strike != null && p.expiryDate)
        out.push({ venue: 'hypercall', instrument: p.symbol, underlying: p.underlying, kind: p.kind, strike: p.strike, expiryDate: p.expiryDate, amount: p.amount, entry: p.entryPrice });
    for (const s of dr.subaccounts)
      for (const p of s.positions)
        if (p.kind && p.strike != null && p.expiryDate)
          out.push({ venue: 'derive', instrument: p.instrument, underlying: p.underlying, kind: p.kind, strike: p.strike, expiryDate: p.expiryDate, amount: p.amount, entry: p.avgPrice, liquidationPrice: p.liquidationPrice });
    return out;
  }, [hc.account, dr.subaccounts]);

  const rows = useHeldRows(legs.map((l) => `${l.underlying}-${l.expiryDate}-${l.strike}-${l.kind === 'call' ? 'C' : 'P'}`));

  // Hypercall liquidates the account per underlying (row 109's model); Derive reports a level per position.
  const hcLiq = useMemo(() => {
    const out = new Map<string, LiquidationWatch[]>();
    const a = hc.account;
    if (!a || a.mode !== 'portfolio') return out;
    for (const u of new Set(a.positions.filter((p) => p.kind).map((p) => p.underlying))) {
      const priced = pricedUnderlying(hc, u, now);
      if (!priced || priced.input.legs.length === 0 || priced.others.length > 0) continue;
      const plan = planHypercallUnderlying(priced.input);
      if (!plan) continue;
      const list: LiquidationWatch[] = [];
      for (const [d, l] of [['down', plan.liquidationDown], ['up', plan.liquidationUp]] as const)
        if ('spot' in l) list.push({ key: `hypercall|${u}|${d}`, label: `Hypercall ${u} account`, spot: priced.input.spot, level: l.spot });
      out.set(u, list);
    }
    return out;
    // Re-plan when the account or its marks change, not every render's clock tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hc.account, hc.instruments, hc.spots]);

  const deriveLiq = useMemo<LiquidationWatch[]>(
    () =>
      dr.subaccounts.flatMap((s) =>
        s.positions
          .filter((p) => p.liquidationPrice != null && p.index != null)
          .map((p) => ({ key: `derive|${s.subaccountId}|${p.instrument}`, label: `Derive ${p.instrument}`, spot: p.index!, level: p.liquidationPrice! })),
      ),
    [dr.subaccounts],
  );

  const { pairs, unhedged } = useMemo(() => pairHeldLegs(legs), [legs]);
  const views = useMemo<PairView[]>(
    () =>
      pairs.map((pair) => ({
        pair,
        value: pairValue(pair, quoteForLeg(rows, pair.long), quoteForLeg(rows, pair.short)),
        liquidations: [
          ...deriveLiq.filter((l) => l.label === `Derive ${pair.long.instrument}` || l.label === `Derive ${pair.short.instrument}`),
          ...((pair.long.venue === 'hypercall' || pair.short.venue === 'hypercall') ? hcLiq.get(pair.underlying) ?? [] : []),
        ],
      })),
    [pairs, rows, deriveLiq, hcLiq],
  );

  const liquidations = useMemo(() => [...deriveLiq, ...[...hcLiq.values()].flat()], [deriveLiq, hcLiq]);
  const alerts = useMemo(() => positionAlerts(views, liquidations, thresholds), [views, liquidations, thresholds]);

  // One notification per alert key until it clears.
  const notified = useRef(new Set<string>());
  useEffect(() => {
    const live = new Set(alerts.map((a) => a.key));
    for (const k of [...notified.current]) if (!live.has(k)) notified.current.delete(k);
    for (const a of alerts) {
      if (notified.current.has(a.key)) continue;
      notified.current.add(a.key);
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') new Notification('options-arb position', { body: a.text, tag: a.key });
    }
  }, [alerts]);

  return { hasWallet: !!hc.wallet || !!dr.wallet, pairs: views, unhedged, liquidations, alerts, thresholds, setThresholds };
}
