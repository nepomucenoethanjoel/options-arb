import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { MatchRow, Venue } from '@options-arb/shared';
import { impliedVol } from '@options-arb/shared';
import type { VenueFeeModel } from './signals/fees';
import { fetchWithTimeout } from './util';

/**
 * Listing & vol-gap watcher (DATA_SOURCES row 104). The ANT trade (2026-12-05…09)
 * came from one maker on a young venue pricing a new underlying ~1.5× the vol of a
 * deeper book on the SAME contracts. Three notices catch that shape early:
 *  - 🆕 a venue lists options on an underlying it did not list before (polled from
 *    each venue's public listing endpoint; says which other venues list it and
 *    whether the app tracks it);
 *  - 📅 a tracked underlying's expiry becomes listed on a second venue (same
 *    expiry time — the only case a cross-venue package settles together);
 *  - 📐 on one shared expiry, venue B's bids sit above venue A's asks across
 *    several near-the-money strikes, in vol terms, for several cycles.
 * Informational: flags stay on the notice (single_maker …); nothing priced or any
 * KPI depends on it. Snapshot in a file so a restart neither re-alerts nor misses.
 */

/** Venues whose public option-listing endpoint is parsed below (fixtures in test/fixtures/listings-*.json). */
export type ListingVenue = Extract<Venue, 'derive' | 'hypercall' | 'deribit' | 'okx' | 'gate'>;
export const LISTING_VENUES: readonly ListingVenue[] = ['derive', 'hypercall', 'deribit', 'okx', 'gate'];

const LISTING_URLS: Record<ListingVenue, { url: string; body?: unknown }> = {
  derive: { url: 'https://api.derive.xyz/v3/public/get_all_currencies', body: {} },
  hypercall: { url: 'https://api.hypercall.xyz/markets' },
  deribit: { url: 'https://www.deribit.com/api/v2/public/get_instruments?currency=any&kind=option&expired=false' },
  okx: { url: 'https://www.okx.com/api/v5/public/underlying?instType=OPTION' },
  gate: { url: 'https://api.gateio.ws/api/v4/options/underlyings' },
};

const symbols = (xs: unknown[]): string[] =>
  [...new Set(xs.filter((x): x is string => typeof x === 'string' && x.length > 0).map((x) => x.toUpperCase()))].sort();

/** Each venue's response → the option underlyings it lists, as bare upper-case symbols. Throws on a shape change. */
export function parseListing(venue: ListingVenue, body: unknown): string[] {
  const b = body as Record<string, unknown>;
  let out: string[];
  switch (venue) {
    case 'derive': {
      // get_all_currencies: one entry per currency; `option` is null when no options market exists.
      const rows = b.result as Array<{ currency?: unknown; option?: unknown }>;
      if (!Array.isArray(rows)) throw new Error('derive listing: no result array');
      out = symbols(rows.filter((r) => r.option != null).map((r) => r.currency));
      break;
    }
    case 'hypercall': {
      const rows = b.data as Array<{ underlying?: unknown }>;
      if (!Array.isArray(rows)) throw new Error('hypercall listing: no data array');
      out = symbols(rows.map((r) => r.underlying));
      break;
    }
    case 'deribit': {
      // Inverse (BTC/USD) and linear (BTC_USDC) chains share a base currency.
      const rows = b.result as Array<{ base_currency?: unknown; kind?: unknown }>;
      if (!Array.isArray(rows)) throw new Error('deribit listing: no result array');
      out = symbols(rows.filter((r) => r.kind === 'option').map((r) => r.base_currency));
      break;
    }
    case 'okx': {
      const data = b.data as unknown[][];
      if (b.code !== '0' || !Array.isArray(data)) throw new Error(`okx listing: code ${String(b.code)}`);
      out = symbols(data.flat().map((u) => (typeof u === 'string' ? u.split('-')[0] : null)));
      break;
    }
    case 'gate': {
      const rows = (Array.isArray(body) ? body : b.result) as Array<{ name?: unknown }>;
      if (!Array.isArray(rows)) throw new Error('gate listing: not an array');
      out = symbols(rows.map((r) => (typeof r.name === 'string' ? r.name.split('_')[0] : null)));
      break;
    }
  }
  if (out.length === 0) throw new Error(`${venue} listing: empty`);
  return out;
}

export interface ListingChange {
  venue: ListingVenue;
  underlying: string;
  /** Other venues listing the same symbol right now. */
  alsoOn: ListingVenue[];
  tracked: boolean;
}

/** New (venue, underlying) listings vs the stored snapshot. A venue absent from `prev` is a baseline, not news. */
export function diffListings(
  prev: Partial<Record<ListingVenue, string[]>>,
  next: Partial<Record<ListingVenue, string[]>>,
  tracked: readonly string[],
): ListingChange[] {
  const trackedSet = new Set(tracked.map((t) => t.toUpperCase()));
  const changes: ListingChange[] = [];
  for (const venue of LISTING_VENUES) {
    const before = prev[venue];
    const after = next[venue];
    if (!before || !after) continue;
    const had = new Set(before);
    for (const u of after) {
      if (had.has(u)) continue;
      const alsoOn = LISTING_VENUES.filter((v) => v !== venue && next[v]?.includes(u));
      changes.push({ venue, underlying: u, alsoOn, tracked: trackedSet.has(u) });
    }
  }
  return changes;
}

const VENUE_NAME: Partial<Record<Venue, string>> = {
  derive: 'Derive', hypercall: 'Hypercall', deribit: 'Deribit', okx: 'OKX', gate: 'Gate', aevo: 'Aevo', paradex: 'Paradex', coincall: 'Coincall', callput: 'Callput',
};
const vname = (v: Venue): string => VENUE_NAME[v] ?? v;

export function formatListingChanges(changes: ListingChange[]): string {
  const lines = changes.map((c) => {
    const where = c.alsoOn.length ? `also on ${c.alsoOn.map(vname).join(', ')}` : 'no other watched venue lists it';
    const action = c.tracked ? 'tracked' : c.alsoOn.length ? `not tracked — add ${c.underlying} to UNDERLYINGS to compare` : 'not tracked';
    return `• ${vname(c.venue)} now lists ${c.underlying} options — ${where} · ${action}`;
  });
  return `🆕 LISTINGS\n${lines.join('\n')}`;
}

// ── expiry & vol gaps from a cycle's matched rows ────────────────────────────

/**
 * Quote flags that make a cross not a cross: a different underlying index (wrapper
 * tokens vs the ETF/metal), a price nobody stands behind, a venue the user can't trade.
 */
export const VOL_GAP_SKIP_FLAGS: ReadonlySet<string> = new Set(['wrapper_basis', 'indicative_quote', 'reference_venue']);

/** A leg counts toward an expiry/vol comparison only when it is the same contract (no strike/expiry offset). */
function exactLeg(row: MatchRow, v: Venue) {
  const leg = row.legs[v];
  if (!leg?.quote || (leg.strikeOffset ?? 0) !== 0 || (leg.expiryOffsetDays ?? 0) !== 0) return null;
  return leg.quote;
}

/** Venues quoting each (underlying, expiry) exactly — keyed `${underlying}|${expiryTs}`. Synthesized venues excluded. */
export function venuesByExpiry(rows: Iterable<MatchRow>, exclude: readonly Venue[] = ['olive']): Map<string, Set<Venue>> {
  const out = new Map<string, Set<Venue>>();
  for (const r of rows) {
    const key = `${r.underlying}|${r.expiryTs}`;
    for (const v of Object.keys(r.legs) as Venue[]) {
      if (exclude.includes(v) || !exactLeg(r, v)) continue;
      let set = out.get(key);
      if (!set) out.set(key, (set = new Set()));
      set.add(v);
    }
  }
  return out;
}

/** One contract where the sell venue's bid is above the buy venue's ask. */
export interface VolGapContract {
  pairKey: string;
  strike: number;
  kind: 'call' | 'put';
  ask: number;
  askSize: number | null;
  bid: number;
  bidSize: number | null;
  ivAsk: number;
  ivBid: number;
  /** bid − ask, per contract, before fees. */
  crossUsd: number;
  /** crossUsd less both venues' per-contract taker fees (signals/fees.ts). */
  netPerContractUsd: number;
  /** Smaller displayed size of the two sides (null when a venue shows none). */
  size: number | null;
  /** size × netPerContractUsd less both venues' per-order fees; null when size is unknown. */
  netUsd: number | null;
  /** Still positive after fees — per contract, and at the shown size when it is known. */
  paysAfterFees: boolean;
  flags: string[];
}

export interface VolGap {
  key: string;
  underlying: string;
  expiryTs: number;
  expiryDate: string;
  buyVenue: Venue;
  sellVenue: Venue;
  /** Near-the-money strikes where both an ask (buy venue) and a bid (sell venue) exist. */
  compared: number;
  /** …of which the sell venue's bid is above the buy venue's ask AFTER both venues' fees (what the thresholds count). */
  crossing: number;
  /** …of which it is above before fees. */
  crossingBeforeFees: number;
  /** Median of IV(sell bid) − IV(buy ask) over the contracts that pay after fees (all crossing ones when none do), vol points (0.25 = 25 vols). */
  medianVolGap: number;
  /** Median of (bid − ask) ÷ ask over the same contracts. */
  medianCrossPct: number;
  /** Σ netUsd over the contracts that pay after fees and show a size on both sides. */
  sumNetUsd: number;
  /** Smallest displayed size on either side across the contracts that pay after fees (null when a venue shows none). */
  minSize: number | null;
  spot: number;
  /** Every crossing contract, the ones that pay after fees first, by netUsd. */
  contracts: VolGapContract[];
  flags: string[];
}

export interface VolGapOptions {
  /** |ln(K/S)| bound for "near the money". */
  maxLogMoneyness: number;
  /** Quotes older than this are ignored. */
  staleMs: number;
  exclude: readonly Venue[];
  /** Per-venue fee models (signals/fees.ts). A venue without one is charged nothing. */
  fees?: Partial<Record<Venue, VenueFeeModel>>;
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/**
 * Every (underlying, expiry, buy venue, sell venue) with at least one crossing strike.
 * Vol is backed out of each price with the venue's own index as forward, no discounting
 * (both sides of a pair use the same inputs, so the gap is what matters, not the level).
 */
export function expiryVolGaps(rows: Iterable<MatchRow>, now: number, opts: VolGapOptions): VolGap[] {
  const groups = new Map<string, { underlying: string; expiryTs: number; expiryDate: string; spot: number; pts: VolGapContract[]; compared: number; buy: Venue; sell: Venue }>();
  for (const r of rows) {
    const tau = (r.expiryTs - now) / (365 * 86_400_000);
    if (!(tau > 0)) continue;
    const venues = (Object.keys(r.legs) as Venue[]).filter((v) => !opts.exclude.includes(v));
    for (const buy of venues) {
      const qa = exactLeg(r, buy);
      if (!qa || qa.ask == null || qa.ask <= 0 || now - qa.ts > opts.staleMs || qa.flags?.some((f) => VOL_GAP_SKIP_FLAGS.has(f))) continue;
      for (const sell of venues) {
        if (sell === buy) continue;
        const qb = exactLeg(r, sell);
        if (!qb || qb.bid == null || qb.bid <= 0 || now - qb.ts > opts.staleMs || qb.flags?.some((f) => VOL_GAP_SKIP_FLAGS.has(f))) continue;
        const spot = qa.indexPrice ?? qb.indexPrice;
        if (spot == null || spot <= 0 || Math.abs(Math.log(r.strike / spot)) > opts.maxLogMoneyness) continue;
        const key = `${r.underlying}|${r.expiryTs}|${buy}>${sell}`;
        let g = groups.get(key);
        if (!g) groups.set(key, (g = { underlying: r.underlying, expiryTs: r.expiryTs, expiryDate: r.expiryDate, spot, pts: [], compared: 0, buy, sell }));
        g.compared++;
        if (qb.bid <= qa.ask) continue;
        const base = { forward: spot, strike: r.strike, tauYears: tau, discountFactor: 1, kind: r.kind };
        const ivAsk = impliedVol(qa.ask, base);
        const ivBid = impliedVol(qb.bid, base);
        if (ivAsk == null || ivBid == null) continue;
        const ctx = { notional: spot, underlying: r.underlying, kind: r.kind, strike: r.strike, tteDays: tau * 365 };
        const feeBuy = opts.fees?.[buy];
        const feeSell = opts.fees?.[sell];
        const crossUsd = qb.bid - qa.ask;
        const netPerContractUsd =
          crossUsd - (feeBuy?.perContract({ ...ctx, legPrice: qa.ask, side: 'buy' }) ?? 0) - (feeSell?.perContract({ ...ctx, legPrice: qb.bid, side: 'sell' }) ?? 0);
        const size = qa.askSize != null && qa.askSize > 0 && qb.bidSize != null && qb.bidSize > 0 ? Math.min(qa.askSize, qb.bidSize) : null;
        const netUsd = size == null ? null : size * netPerContractUsd - (feeBuy?.perOrder ?? 0) - (feeSell?.perOrder ?? 0);
        g.pts.push({
          pairKey: r.pairKey, strike: r.strike, kind: r.kind, ask: qa.ask, askSize: qa.askSize ?? null, bid: qb.bid, bidSize: qb.bidSize ?? null,
          ivAsk, ivBid, crossUsd, netPerContractUsd, size, netUsd,
          paysAfterFees: netPerContractUsd > 0 && (netUsd == null || netUsd > 0),
          flags: [...new Set([...(qa.flags ?? []), ...(qb.flags ?? [])])].sort(),
        });
      }
    }
  }
  const out: VolGap[] = [];
  for (const [key, g] of groups) {
    if (g.pts.length === 0) continue;
    const paying = g.pts.filter((p) => p.paysAfterFees);
    const basis = paying.length > 0 ? paying : g.pts;
    const sizes = paying.map((p) => p.size);
    out.push({
      key, underlying: g.underlying, expiryTs: g.expiryTs, expiryDate: g.expiryDate, buyVenue: g.buy, sellVenue: g.sell,
      compared: g.compared, crossing: paying.length, crossingBeforeFees: g.pts.length,
      medianVolGap: median(basis.map((p) => p.ivBid - p.ivAsk)),
      medianCrossPct: median(basis.map((p) => p.crossUsd / p.ask)),
      sumNetUsd: paying.reduce((s, p) => s + (p.netUsd ?? 0), 0),
      minSize: sizes.length === 0 || sizes.some((s) => s == null) ? null : Math.min(...(sizes as number[])),
      spot: g.spot,
      contracts: [...g.pts].sort((a, b) => Number(b.paysAfterFees) - Number(a.paysAfterFees) || (b.netUsd ?? b.netPerContractUsd) - (a.netUsd ?? a.netPerContractUsd)),
      flags: [...new Set(basis.flatMap((p) => p.flags))].sort(),
    });
  }
  return out.sort((a, b) => b.medianVolGap - a.medianVolGap);
}

export interface VolGapThresholds {
  minStrikes: number;
  minVolGap: number;
  minCrossPct: number;
}

export const passesVolGap = (g: VolGap, t: VolGapThresholds): boolean =>
  g.crossing >= t.minStrikes && g.medianVolGap >= t.minVolGap && g.medianCrossPct >= t.minCrossPct;

const fmtExpiry = (ts: number): string => new Date(ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

/** Contracts listed in a notice; the rest are counted. */
const VOL_GAP_LINES = 6;

const fmtNum = (x: number): string => String(+x.toFixed(4));
const fmtSz = (x: number | null): string => (x == null ? 'size ?' : String(Math.round(x)));

export function formatVolGap(g: VolGap): string {
  const flags = g.flags.length ? ` · flags: ${g.flags.join(', ')}` : '';
  const paying = g.contracts.filter((c) => c.paysAfterFees);
  const total = paying.some((c) => c.netUsd != null) ? ` · $${g.sumNetUsd.toFixed(2)} after fees at the shown sizes` : '';
  const lines = paying.slice(0, VOL_GAP_LINES).map((c) => {
    const at = c.netUsd == null ? 'size not shown on one side' : `$${c.netUsd.toFixed(2)} for ${fmtSz(c.size)}`;
    return (
      `• ${fmtNum(c.strike)} ${c.kind === 'call' ? 'C' : 'P'}: buy ${fmtNum(c.ask)} ×${fmtSz(c.askSize)} → sell ${fmtNum(c.bid)} ×${fmtSz(c.bidSize)}` +
      ` · +$${c.netPerContractUsd.toFixed(3)}/ct after fees · ${at}`
    );
  });
  const more = paying.length > VOL_GAP_LINES ? [`+${paying.length - VOL_GAP_LINES} more after fees`] : [];
  const unpaid = g.crossingBeforeFees - g.crossing;
  const note = unpaid > 0 ? [`(${unpaid} more cross only before fees)`] : [];
  return [
    `📐 VOL GAP — ${g.underlying} ${fmtExpiry(g.expiryTs)}: buy ${vname(g.buyVenue)} / sell ${vname(g.sellVenue)}`,
    `${g.crossing}/${g.compared} near-money strikes cross after fees · median ${(g.medianVolGap * 100).toFixed(0)} vols, ${(g.medianCrossPct * 100).toFixed(0)}% of the ask${total} · spot ${g.spot}${flags}`,
    ...lines,
    ...more,
    ...note,
  ].join('\n');
}

export function formatNewExpiry(underlying: string, expiryTs: number, added: Venue[], all: Venue[], gaps: VolGap[]): string {
  const best = gaps[0];
  const gap = best ? ` · widest cross: buy ${vname(best.buyVenue)} / sell ${vname(best.sellVenue)}, ${(best.medianVolGap * 100).toFixed(0)} vols on ${best.crossing} strikes` : ' · no crossing quotes yet';
  return `📅 EXPIRY — ${underlying} ${fmtExpiry(expiryTs)} now listed on ${all.map(vname).join(' + ')} (new: ${added.map(vname).join(', ')})${gap}`;
}

// ── the watcher ──────────────────────────────────────────────────────────────

interface Stored {
  listings: Partial<Record<ListingVenue, string[]>>;
  /** `${underlying}|${expiryTs}` → every venue ever seen quoting it exactly (kept until expiry). */
  expiries: Record<string, Venue[]>;
}

export interface ListingWatcherOptions extends VolGapThresholds {
  stateFile: string;
  /** Listing endpoints polled; others ignored. */
  venues: readonly ListingVenue[];
  tracked: readonly string[];
  listingIntervalMs: number;
  /** Consecutive cycles a gap must pass before a notice. */
  sustainCycles: number;
  cooldownMs: number;
  maxLogMoneyness: number;
  notify: (text: string) => Promise<boolean>;
  fetchJson?: (venue: ListingVenue) => Promise<unknown>;
}

export interface ListingWatchSnapshot {
  listings: Partial<Record<ListingVenue, string[]>>;
  lastListingPollAt: number | null;
  listingErrors: Partial<Record<ListingVenue, string>>;
  gaps: VolGap[];
  lastCycleAt: number | null;
}

export class ListingWatcher {
  private timer: NodeJS.Timeout | null = null;
  private stored: Stored;
  private readonly streak = new Map<string, number>();
  private readonly lastSent = new Map<string, number>();
  private gaps: VolGap[] = [];
  private lastCycleAt: number | null = null;
  private lastListingPollAt: number | null = null;
  private listingErrors: Partial<Record<ListingVenue, string>> = {};
  private sending = false;

  constructor(private readonly opts: ListingWatcherOptions) {
    this.stored = this.load();
  }

  private load(): Stored {
    try {
      if (existsSync(this.opts.stateFile)) {
        const s = JSON.parse(readFileSync(this.opts.stateFile, 'utf8')) as Partial<Stored>;
        return { listings: s.listings ?? {}, expiries: s.expiries ?? {} };
      }
    } catch {
      /* unreadable snapshot → fresh baseline */
    }
    return { listings: {}, expiries: {} };
  }

  private save(): void {
    writeFileSync(this.opts.stateFile, JSON.stringify(this.stored, null, 1));
  }

  private async fetchJson(venue: ListingVenue): Promise<unknown> {
    if (this.opts.fetchJson) return this.opts.fetchJson(venue);
    const { url, body } = LISTING_URLS[venue];
    const res = await fetchWithTimeout(url, body === undefined
      ? { headers: { Accept: 'application/json' } }
      : { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  /** One listing pass. A venue that fails keeps its stored list (no alert on errors); the first read of a venue is its baseline. */
  async pollListings(): Promise<ListingChange[]> {
    const next: Partial<Record<ListingVenue, string[]>> = { ...this.stored.listings };
    const errors: Partial<Record<ListingVenue, string>> = {};
    for (const v of this.opts.venues) {
      try {
        next[v] = parseListing(v, await this.fetchJson(v));
      } catch (err) {
        errors[v] = err instanceof Error ? err.message : String(err);
      }
    }
    this.lastListingPollAt = Date.now();
    this.listingErrors = errors;
    const changes = diffListings(this.stored.listings, next, this.opts.tracked);
    // Store only after delivery, so an undelivered listing is re-sent next poll.
    if (changes.length === 0 || (await this.opts.notify(formatListingChanges(changes)))) {
      this.stored.listings = next;
      this.save();
    }
    return changes;
  }

  /** Called after every cycle with its matched rows. Returns the notices it sent. */
  async observeCycle(rows: Iterable<MatchRow>, now: number, staleMs: number, fees?: Partial<Record<Venue, VenueFeeModel>>): Promise<string[]> {
    const list = [...rows];
    this.lastCycleAt = now;
    this.gaps = expiryVolGaps(list, now, { maxLogMoneyness: this.opts.maxLogMoneyness, staleMs, exclude: ['olive'], fees });
    if (this.sending) return [];
    this.sending = true;
    try {
      const sent: string[] = [];
      const firstCycle = Object.keys(this.stored.expiries).length === 0;
      let dirty = false;
      for (const [key, venues] of venuesByExpiry(list)) {
        const had = this.stored.expiries[key];
        const added = [...venues].filter((v) => !had?.includes(v));
        if (added.length === 0) continue;
        const all = [...new Set([...(had ?? []), ...venues])].sort() as Venue[];
        // Baseline: the first cycle, a brand-new single-venue expiry, or an expiry first seen already shared.
        const announce = !firstCycle && had != null && all.length >= 2;
        if (announce) {
          const [underlying, ts] = key.split('|');
          const text = formatNewExpiry(underlying!, Number(ts), added, all, this.gaps.filter((g) => `${g.underlying}|${g.expiryTs}` === key));
          if (!(await this.opts.notify(text))) continue;
          sent.push(text);
        }
        this.stored.expiries[key] = all;
        dirty = true;
      }
      for (const key of Object.keys(this.stored.expiries)) {
        if (Number(key.split('|')[1]) < now) {
          delete this.stored.expiries[key];
          dirty = true;
        }
      }
      if (dirty) this.save();

      const passing = new Set<string>();
      for (const g of this.gaps) {
        if (!passesVolGap(g, this.opts)) continue;
        passing.add(g.key);
        const n = (this.streak.get(g.key) ?? 0) + 1;
        this.streak.set(g.key, n);
        if (n < this.opts.sustainCycles || now - (this.lastSent.get(g.key) ?? 0) < this.opts.cooldownMs) continue;
        const text = formatVolGap(g);
        if (await this.opts.notify(text)) {
          this.lastSent.set(g.key, now);
          sent.push(text);
        }
      }
      for (const k of [...this.streak.keys()]) if (!passing.has(k)) this.streak.delete(k);
      return sent;
    } finally {
      this.sending = false;
    }
  }

  snapshot(): ListingWatchSnapshot {
    return { listings: this.stored.listings, lastListingPollAt: this.lastListingPollAt, listingErrors: this.listingErrors, gaps: this.gaps, lastCycleAt: this.lastCycleAt };
  }

  start(): void {
    const run = () => {
      void this.pollListings().catch((err) => console.warn('[listing-watch] listing poll failed:', err instanceof Error ? err.message : err));
    };
    run();
    this.timer = setInterval(run, this.opts.listingIntervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
