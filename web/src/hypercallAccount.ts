import { useEffect, useSyncExternalStore } from 'react';
import { MS_PER_YEAR, parseHypercallPortfolio, type AccountUnderlyingInput, type HypercallAccount, type PortfolioOption } from '@options-arb/shared';

/**
 * The owner's Hypercall account, read in this browser from Hypercall's public, read-only API (CORS open,
 * row 109). The wallet address is kept in this browser's localStorage only — it never reaches the
 * server, the repo or its config.
 */
const WALLET_KEY = 'options-arb.hypercallWallet';
const API = 'https://api.hypercall.xyz';
const POLL_MS = 15_000;
export const WALLET_PATTERN = /^0x[0-9a-fA-F]{40}$/;

export interface InstrumentInfo {
  expiryTs: number;
  /** Mark IV, fraction. */
  vol: number;
  spot: number;
}

export interface AccountState {
  wallet: string | null;
  account: HypercallAccount | null;
  /** By instrument name, for every underlying held or requested. */
  instruments: Record<string, InstrumentInfo>;
  spots: Record<string, number>;
  error: string | null;
  loadedAt: number | null;
  loading: boolean;
}

let state: AccountState = {
  wallet: readWallet(),
  account: null,
  instruments: {},
  spots: {},
  error: null,
  loadedAt: null,
  loading: false,
};
const listeners = new Set<() => void>();
const requested = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
let inFlight = false;

function readWallet(): string | null {
  const w = globalThis.localStorage?.getItem(WALLET_KEY) ?? null;
  return w && WALLET_PATTERN.test(w) ? w : null;
}

function set(patch: Partial<AccountState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

async function getJson(url: string): Promise<unknown> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function refresh() {
  if (inFlight) return;
  const wallet = state.wallet;
  if (!wallet) return;
  inFlight = true;
  set({ loading: true });
  try {
    const account = parseHypercallPortfolio(await getJson(`${API}/portfolio?wallet=${wallet}`));
    if (!account) throw new Error('unexpected portfolio response');
    const underlyings = new Set([...account.positions.filter((p) => p.kind).map((p) => p.underlying), ...requested]);
    const instruments: Record<string, InstrumentInfo> = { ...state.instruments };
    const spots: Record<string, number> = { ...state.spots };
    await Promise.all(
      [...underlyings].map(async (u) => {
        const j = (await getJson(`${API}/options-summary?currency=${encodeURIComponent(u)}&kind=option`)) as { result?: Record<string, unknown>[] };
        for (const x of j.result ?? []) {
          const name = String(x.instrument_name);
          const expiryTs = Number(x.expiration_timestamp);
          const vol = Number(x.mark_iv);
          const spot = Number(x.underlying_price);
          if (Number.isFinite(spot) && spot > 0) spots[u] = spot;
          if (Number.isFinite(expiryTs) && vol > 0 && spot > 0) instruments[name] = { expiryTs, vol, spot };
        }
      }),
    );
    if (state.wallet === wallet) set({ account, instruments, spots, error: null, loadedAt: Date.now() });
  } catch (e) {
    if (state.wallet === wallet) set({ error: e instanceof Error ? e.message : String(e) });
  } finally {
    inFlight = false;
    set({ loading: false });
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

export function setWallet(wallet: string | null) {
  if (wallet) globalThis.localStorage?.setItem(WALLET_KEY, wallet);
  else globalThis.localStorage?.removeItem(WALLET_KEY);
  set({ wallet, account: null, error: null, loadedAt: null });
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

/** The account, polled while any component uses it; `underlying` adds that chain's marks (for a trade under consideration). */
export function useHypercallAccount(underlying?: string): AccountState {
  useEffect(() => {
    if (underlying && !requested.has(underlying)) {
      requested.add(underlying);
      void refresh();
    }
  }, [underlying]);
  return useSyncExternalStore(subscribe, () => state);
}

export interface PricedUnderlying {
  input: AccountUnderlyingInput;
  /** Option positions without a live mark (expired, or missing from the chain) — left out of the model. */
  unpriced: string[];
  /** Non-option positions on this underlying (perps): the model doesn't move them. */
  others: string[];
}

/**
 * This underlying's option positions priced at the venue's marks, with the account totals, ready for
 * planHypercallUnderlying. σ uses the largest short's IV to its expiry (or the given fallback).
 */
export function pricedUnderlying(s: AccountState, underlying: string, now: number, fallback?: { vol: number; tauYears: number }): PricedUnderlying | null {
  const a = s.account;
  const spot = s.spots[underlying];
  if (!a || !(spot > 0)) return null;
  const legs: (PortfolioOption & { symbol: string })[] = [];
  const unpriced: string[] = [];
  const others: string[] = [];
  for (const p of a.positions) {
    if (p.underlying !== underlying) continue;
    if (!p.kind || p.strike == null) {
      others.push(p.symbol);
      continue;
    }
    const info = s.instruments[p.symbol];
    const tauYears = info ? (info.expiryTs - now) / MS_PER_YEAR : NaN;
    if (!info || !(tauYears > 0)) {
      unpriced.push(p.symbol);
      continue;
    }
    legs.push({ symbol: p.symbol, kind: p.kind, strike: p.strike, tauYears, vol: info.vol, amount: p.amount });
  }
  const anchor = [...legs].sort((x, y) => x.amount - y.amount)[0];
  const sigmaVol = anchor?.vol ?? fallback?.vol ?? NaN;
  const sigmaTau = anchor?.tauYears ?? fallback?.tauYears ?? NaN;
  return {
    input: { spot, legs, equity: a.equity, imRequired: a.imRequired, mmRequired: a.mmRequired, sigmaVol, sigmaTau },
    unpriced,
    others,
  };
}
