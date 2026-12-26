import { useSyncExternalStore } from 'react';

/**
 * The owner's cash for new trades, USD, one total across venues. Kept in this browser's localStorage only: no
 * request carries it, so the server and its alerts never know it. Null = not set, and nothing is scaled.
 */
const KEY = 'options-arb.cash';
const listeners = new Set<() => void>();

export function parseCash(raw: string | null | undefined): number | null {
  const n = Number((raw ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function read(): number | null {
  try {
    return parseCash(localStorage.getItem(KEY));
  } catch {
    return null;
  }
}

let cash = read();

export function setCash(next: number | null): void {
  cash = next;
  try {
    if (next == null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, String(next));
  } catch {
    // storage blocked: the amount still works for this page view
  }
  for (const l of listeners) l();
}

export function useCash(): number | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => cash,
  );
}
