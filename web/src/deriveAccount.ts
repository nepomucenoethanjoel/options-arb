import { useSyncExternalStore } from 'react';
import { parseDeriveMarginWatch, type DeriveSubaccount } from '@options-arb/shared';
import { WALLET_PATTERN } from './hypercallAccount';

/**
 * The owner's Derive account, read from Derive's public, read-only account methods (row 120) through the
 * app server's relay (Derive's CORS admits derive.xyz only). The wallet is kept in this browser's
 * localStorage; each request carries it (or a subaccount id) and the server keeps neither.
 */
const WALLET_KEY = 'options-arb.deriveWallet';
const POLL_MS = 15_000;

export interface DeriveAccountState {
  wallet: string | null;
  /** Subaccounts holding positions or value. */
  subaccounts: DeriveSubaccount[];
  error: string | null;
  loadedAt: number | null;
}

let state: DeriveAccountState = { wallet: readWallet(), subaccounts: [], error: null, loadedAt: null };
let ids: { wallet: string; ids: number[] } | null = null;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;
let inFlight = false;

function readWallet(): string | null {
  const w = globalThis.localStorage?.getItem(WALLET_KEY) ?? null;
  return w && WALLET_PATTERN.test(w) ? w : null;
}

function set(patch: Partial<DeriveAccountState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

async function relay(body: object): Promise<unknown> {
  const r = await fetch('/api/derive-account', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = (await r.json()) as { result?: unknown; error?: string };
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j.result;
}

async function refresh() {
  const wallet = state.wallet;
  if (inFlight || !wallet) return;
  inFlight = true;
  try {
    if (ids?.wallet !== wallet) {
      const res = (await relay({ wallet })) as { subaccount_ids?: number[] };
      ids = { wallet, ids: (res.subaccount_ids ?? []).filter((n) => Number.isSafeInteger(n)).slice(0, 10) };
    }
    const subs = await Promise.all(ids.ids.map(async (id) => parseDeriveMarginWatch(await relay({ subaccountId: id }))));
    const subaccounts = subs.filter((s): s is DeriveSubaccount => s != null && (s.positions.length > 0 || s.value >= 1));
    if (state.wallet === wallet) set({ subaccounts, error: null, loadedAt: Date.now() });
  } catch (e) {
    if (state.wallet === wallet) set({ error: e instanceof Error ? e.message : String(e) });
  } finally {
    inFlight = false;
  }
}

function schedule() {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!state.wallet || listeners.size === 0) return;
  timer = setTimeout(async () => {
    await refresh();
    schedule();
  }, POLL_MS);
}

export function setDeriveWallet(wallet: string | null) {
  if (wallet) globalThis.localStorage?.setItem(WALLET_KEY, wallet);
  else globalThis.localStorage?.removeItem(WALLET_KEY);
  ids = null;
  set({ wallet, subaccounts: [], error: null, loadedAt: null });
  if (wallet) void refresh();
  schedule();
}

function subscribe(l: () => void) {
  listeners.add(l);
  if (listeners.size === 1) {
    void refresh();
    schedule();
  }
  return () => {
    listeners.delete(l);
    if (listeners.size === 0 && timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

/** The Derive account, polled every 15 s while any component uses it. */
export function useDeriveAccount(): DeriveAccountState {
  return useSyncExternalStore(subscribe, () => state);
}
