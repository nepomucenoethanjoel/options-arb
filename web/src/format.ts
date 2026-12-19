import type { Liquidation } from '@options-arb/shared';
/** Fraction (0.55) → "55.0%". */
export function pct(v: number | null | undefined, dp = 1): string {
  return v == null ? '–' : `${(v * 100).toFixed(dp)}%`;
}

export function num(v: number | null | undefined, dp = 2): string {
  return v == null ? '–' : v.toFixed(dp);
}

export function usd(v: number | null | undefined, dp = 2): string {
  return v == null || !Number.isFinite(v) ? '–' : `$${v.toFixed(dp)}`;
}

/** Contract count: whole units stay whole, fractional caps (e.g. custody
 * limits like 0.49 ZEC) keep a decimal instead of rounding to "0". */
export function fmtSize(v: number | null | undefined): string {
  if (v == null) return '–';
  return v >= 10 ? v.toFixed(0) : v.toFixed(2);
}

export function expiryLabel(expiryDate: string): string {
  return `${expiryDate.slice(0, 4)}-${expiryDate.slice(4, 6)}-${expiryDate.slice(6, 8)}`;
}

export function ago(ts: number | null | undefined): string {
  if (ts == null) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

export function daysTo(ts: number): string {
  const d = (ts - Date.now()) / 86_400_000;
  if (d < 0) return 'expired';
  if (d < 1) return `${Math.round(d * 24)}h`;
  return `${d.toFixed(1)}d`;
}

export function pairLabel(pairKey: string): string {
  const [u, dateTag, strike, kind] = pairKey.split('-');
  // Non-08:00 UTC expiries carry their time: 20261127T16 → 2026-11-27 16:00 UTC.
  const [date, hhmm] = dateTag.split('T');
  const time = hhmm ? ` ${hhmm.slice(0, 2)}:${hhmm.slice(2, 4) || '00'} UTC` : '';
  return `${u} ${expiryLabel(date)}${time} ${Number(strike).toLocaleString()} ${kind === 'C' ? 'Call' : 'Put'}`;
}

export const HEALTH_COLORS: Record<string, string> = {
  ok: 'var(--ok)',
  stale: 'var(--warn)',
  degraded: 'var(--warn)',
  error: 'var(--bad)',
  unknown: 'var(--muted)',
};

/** A liquidation level with its move from spot. */
export function liqText(l: Liquidation, spot: number): string {
  if ('belowNow' in l) return 'below MM now';
  if ('none' in l) return 'none';
  return `${l.spot.toFixed(2)} (${((l.spot / spot - 1) * 100).toFixed(1)}%)`;
}

export function pctText(p: number): string {
  if (p < 0.0001) return '< 0.01%';
  return `${(p * 100).toFixed(p < 0.01 ? 2 : p < 0.1 ? 1 : 0)}%`;
}

export function sigmaText(l: Liquidation): string {
  return 'sigmas' in l ? `${l.sigmas.toFixed(1)}σ` : '–';
}

export function touchText(l: Liquidation): string {
  return 'touchProb' in l ? pctText(l.touchProb) : '–';
}
