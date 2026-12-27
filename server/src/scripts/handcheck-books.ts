/**
 * Independent verification of one LIVE book-venue pair signal (no Olive
 * leg): re-fetch each venue's RAW quote (no adapter code), recompute the
 * profit fields with independently written fee formulas, compare against
 * the server's /api/pair signal. Olive pairs are covered by handcheck.ts.
 *
 *   npx tsx src/scripts/handcheck-books.ts            # top book-pair opportunity
 *   PAIR_KEY=SOL-20261106-100-C npx tsx src/scripts/handcheck-books.ts
 */
import { bsPrice, impliedVol } from '@options-arb/shared';
import { loadConfig } from '../config';
import { hypercallShortMargin } from '../signals/hypercallMargin';
import { standardShortInitialMargin } from '../signals/margin';

const APP = process.env.APP_URL ?? 'http://127.0.0.1:8799';
const BOOK_VENUES = ['derive', 'coincall', 'hypercall', 'callput', 'deribit', 'okx', 'gate', 'paradex', 'aevo'] as const;
type BookVenue = (typeof BOOK_VENUES)[number];

const n = (v: unknown): number | null => {
  const x = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(x) ? x : null;
};
const pos = (v: unknown): number | null => {
  const x = n(v);
  return x != null && x > 0 ? x : null;
};

interface RawQuote {
  bid: number | null;
  bidSize: number | null;
  ask: number | null;
  askSize: number | null;
  mark: number | null;
  index: number | null;
}

async function deriveRaw(underlying: string, expiryDate: string, name: string): Promise<RawQuote> {
  const post = (host: string) =>
    fetch(`${host}/public/get_tickers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrument_type: 'option', currency: underlying, expiry_date: Number(expiryDate) }),
    }).then((r) => r.json() as Promise<{ result?: { tickers?: Record<string, any> }; tickers?: Record<string, any> }>);
  const v3 = await post('https://api.derive.xyz/v3');
  let t = v3.result?.tickers?.[name];
  if (!t) throw new Error(`Derive ticker ${name} not found`);
  // Same merge rule as the adapter: v3 books can be zeroed; legacy fills them.
  const legacy = await post('https://api.lyra.finance').catch(() => null);
  const lt = legacy?.result?.tickers?.[name] ?? legacy?.tickers?.[name];
  if (lt && !n(t.b) && !n(t.a) && (n(lt.b) || n(lt.a))) t = { ...t, b: lt.b, B: lt.B, a: lt.a, A: lt.A };
  const bid = pos(t.b);
  const ask = pos(t.a);
  return { bid, bidSize: bid != null ? n(t.B) ?? 0 : null, ask, askSize: ask != null ? n(t.A) ?? 0 : null, mark: n(t.option_pricing?.m), index: pos(t.I) };
}

async function coincallRaw(underlying: string, symbol: string): Promise<RawQuote> {
  const res = await fetch(`https://api.coincall.com/open/option/get/v1/${underlying}USD`);
  const body = (await res.json()) as { data?: Array<{ callOption?: any; putOption?: any }> };
  const o = (body.data ?? []).flatMap((e) => [e.callOption, e.putOption]).find((x) => x?.symbol === symbol);
  if (!o) throw new Error(`Coincall ${symbol} not found`);
  const bid = pos(o.bid);
  const ask = pos(o.ask);
  return { bid, bidSize: bid != null ? n(o.bidSize) : null, ask, askSize: ask != null ? n(o.askSize) : null, mark: n(o.markPrice), index: pos(o.underlyingPrice) };
}

async function hypercallRaw(name: string): Promise<RawQuote> {
  // The venue's own symbol (SP500 for the app's US500 row) is the instrument id's prefix.
  const res = await fetch(`https://api.hypercall.xyz/options-summary?currency=${name.split('-')[0]}&kind=option&include_rfq_provider_quotes=true`);
  const body = (await res.json()) as { result?: any[] };
  const o = (body.result ?? []).find((x) => x.instrument_name === name);
  if (!o) throw new Error(`Hypercall ${name} not found`);
  let bid: number | null = null, bidSize: number | null = null, ask: number | null = null, askSize: number | null = null;
  for (const q of o.rfq_provider_quotes ?? []) {
    const b = pos(q.bid_price), a = pos(q.ask_price);
    if (b != null && (bid == null || b > bid)) { bid = b; bidSize = n(q.max_bid_size); }
    if (a != null && (ask == null || a < ask)) { ask = a; askSize = n(q.max_ask_size); }
  }
  return { bid, bidSize, ask, askSize, mark: pos(o.mark_price), index: pos(o.underlying_price) };
}

async function callputRaw(underlying: string, name: string): Promise<RawQuote> {
  const feed = (await (await fetch('https://app.callput.app/snapshots/base/market-data.json')).json()) as any;
  const all = Object.values(feed.data?.market?.[underlying]?.options ?? {}).flatMap((e: any) => [...(e.call ?? []), ...(e.put ?? [])]);
  const o: any = all.find((x: any) => x.instrument === name);
  if (!o) throw new Error(`Callput ${name} not found`);
  const mark = pos(o.markPrice);
  // Docs pricing-mechanism: execution = mark ± risk premium.
  const ok = o.isOptionAvailable !== false && mark != null;
  return {
    bid: ok ? mark! * (1 - o.riskPremiumRateForSell) : null,
    bidSize: null,
    ask: ok ? mark! * (1 + o.riskPremiumRateForBuy) : null,
    askSize: null,
    mark,
    index: pos(feed.data?.spotIndices?.[underlying]),
  };
}

async function deribitRaw(name: string): Promise<RawQuote> {
  const body = (await (await fetch(`https://www.deribit.com/api/v2/public/ticker?instrument_name=${encodeURIComponent(name)}`)).json()) as any;
  const t = body.result;
  if (!t) throw new Error(`Deribit ${name} not found`);
  // Inverse (BTC/ETH) prices are coin per coin → × index; USDC-linear are USDC per coin.
  const fx = name.includes('_USDC') ? 1 : t.index_price;
  const usd = (v: unknown) => (pos(v) != null ? pos(v)! * fx : null);
  return { bid: usd(t.best_bid_price), bidSize: pos(t.best_bid_amount), ask: usd(t.best_ask_price), askSize: pos(t.best_ask_amount), mark: usd(t.mark_price), index: pos(t.index_price) };
}

async function okxRaw(instId: string): Promise<RawQuote> {
  const family = instId.split('-').slice(0, 2).join('-');
  const get = async (path: string) => ((await (await fetch(`https://www.okx.com${path}`)).json()) as any).data ?? [];
  const [inst, [t], [m], [i]] = await Promise.all([
    get(`/api/v5/public/instruments?instType=OPTION&instFamily=${family}&instId=${instId}`),
    get(`/api/v5/market/ticker?instId=${instId}`),
    get(`/api/v5/public/mark-price?instType=OPTION&instId=${instId}`),
    get(`/api/v5/market/index-tickers?instId=${family.replace('_UM', '')}`),
  ]);
  if (!t || !inst[0]) throw new Error(`OKX ${instId} not found`);
  // Prices: coin per 1 coin → × index (USD per 1 coin on _UM families). Sizes: contracts × ctVal × ctMult coin.
  const idx = pos(i?.idxPx)!;
  const fx = family.endsWith('_UM') ? 1 : idx;
  const coin = n(inst[0].ctVal)! * n(inst[0].ctMult)!;
  const bid = pos(t.bidPx), ask = pos(t.askPx);
  return { bid: bid != null ? bid * fx : null, bidSize: bid != null ? n(t.bidSz)! * coin : null, ask: ask != null ? ask * fx : null, askSize: ask != null ? n(t.askSz)! * coin : null, mark: pos(m?.markPx) != null ? pos(m.markPx)! * fx : null, index: idx };
}

async function aevoRaw(name: string): Promise<RawQuote> {
  const body = (await (await fetch(`https://api.aevo.xyz/instrument/${encodeURIComponent(name)}`)).json()) as any;
  if (!body?.instrument_name) throw new Error(`Aevo ${name} not found`);
  // USD per 1 coin; amounts in coin.
  const bid = pos(body.best_bid?.price), ask = pos(body.best_ask?.price);
  return { bid, bidSize: bid != null ? n(body.best_bid?.amount) : null, ask, askSize: ask != null ? n(body.best_ask?.amount) : null, mark: pos(body.mark_price), index: pos(body.index_price) };
}

async function gateRaw(underlying: string, name: string): Promise<RawQuote> {
  const get = async (path: string) => (await (await fetch(`https://api.gateio.ws/api/v4${path}`)).json()) as any;
  const [t, c] = await Promise.all([get(`/options/tickers?underlying=${underlying}_USDT`).then((l: any[]) => l.find((x) => x.name === name)), get(`/options/contracts/${name}`)]);
  if (!t || !c?.multiplier) throw new Error(`Gate ${name} not found`);
  // Prices USDT per 1 coin; sizes are contracts × multiplier coin.
  const coin = n(c.multiplier)!;
  const bid = pos(t.bid1_price), ask = pos(t.ask1_price);
  return { bid, bidSize: bid != null ? n(t.bid1_size)! * coin : null, ask, askSize: ask != null ? n(t.ask1_size)! * coin : null, mark: pos(t.mark_price), index: pos(t.index_price) };
}

async function paradexRaw(symbol: string): Promise<RawQuote> {
  const body = (await (await fetch(`https://api.prod.paradex.trade/v1/markets/summary?market=${encodeURIComponent(symbol)}`)).json()) as any;
  const s = body.results?.[0];
  if (!s) throw new Error(`Paradex ${symbol} not found`);
  // USD per 1 coin; sizes already in coin.
  const bid = pos(s.bid), ask = pos(s.ask);
  return { bid, bidSize: bid != null ? n(s.bid_size) : null, ask, askSize: ask != null ? n(s.ask_size) : null, mark: pos(s.mark_price), index: pos(s.underlying_price) };
}

/** Taker fee per contract, written from the venue docs (not fees.ts). */
function feeOf(venue: BookVenue, legPrice: number | null, spot: number, underlying: string, kind: string, strike: number, tteDays: number, deriveBps: number, side: 'buy' | 'sell', hypercallBps = 6.5): number {
  if (venue === 'derive') {
    const f = spot * (deriveBps / 10_000);
    return legPrice != null && legPrice > 0 ? Math.min(f, 0.125 * legPrice) : f;
  }
  if (venue === 'deribit') {
    // taker_commission 0.0003 (live instrument spec) capped 12.5% premium; delivery 0.015% capped 12.5% intrinsic, none on dailies.
    const trade = legPrice != null && legPrice > 0 ? Math.min(spot * 0.0003, 0.125 * legPrice) : spot * 0.0003;
    const intrinsic = Math.max(0, kind === 'call' ? spot - strike : strike - spot);
    return trade + (tteDays < 1 ? 0 : Math.min(spot * 0.00015, 0.125 * intrinsic));
  }
  if (venue === 'okx') {
    // FAQ: taker 0.03% notional capped 7% premium; exercise min(0.02% notional, 7% settlement value), charged on every expiry.
    const trade = legPrice != null && legPrice > 0 ? Math.min(spot * 0.0003, 0.07 * legPrice) : spot * 0.0003;
    const intrinsic = Math.max(0, kind === 'call' ? spot - strike : strike - spot);
    return trade + Math.min(spot * 0.0002, 0.07 * intrinsic);
  }
  if (venue === 'gate') {
    // Live contract fields: taker 3 bps BTC/ETH else 5 bps, cap 12.5% premium; settle 1.5 bps cap 12.5% intrinsic, charged every expiry.
    const rate = underlying === 'BTC' || underlying === 'ETH' ? 0.0003 : 0.0005;
    const trade = legPrice != null && legPrice > 0 ? Math.min(spot * rate, 0.125 * legPrice) : spot * rate;
    const intrinsic = Math.max(0, kind === 'call' ? spot - strike : strike - spot);
    return trade + Math.min(spot * 0.00015, 0.125 * intrinsic);
  }
  if (venue === 'paradex') {
    // Docs: Pro/API taker 0.01% (base assumed notional) capped 12.5% premium; + 0.0075% settlement on ITM, conservative.
    const trade = legPrice != null && legPrice > 0 ? Math.min(spot * 0.0001, 0.125 * legPrice) : spot * 0.0001;
    const intrinsic = Math.max(0, kind === 'call' ? spot - strike : strike - spot);
    return trade + Math.min(spot * 0.000075, intrinsic);
  }
  if (venue === 'aevo') {
    // Docs options-fees: taker 0.05% index notional capped 12.5% premium; settlement 0.015% capped 12.5% payout (Fridays), charged every expiry.
    const trade = legPrice != null && legPrice > 0 ? Math.min(spot * 0.0005, 0.125 * legPrice) : spot * 0.0005;
    const intrinsic = Math.max(0, kind === 'call' ? spot - strike : strike - spot);
    return trade + Math.min(spot * 0.00015, 0.125 * intrinsic);
  }
  if (venue === 'hypercall') return spot * hypercallBps / 10_000; // HYPERCALL_FEE_BPS: 0 while waived, published 5 + 1.5
  if (venue === 'callput') {
    const capped = (bps: number) => (legPrice != null && legPrice > 0 ? Math.min(spot * bps / 10_000, 0.125 * legPrice) : spot * bps / 10_000);
    return capped(side === 'buy' ? 6 : 3) + capped(2);
  }
  const rate = underlying === 'BTC' || underlying === 'ETH' ? 0.0003 : 0.0006;
  const trade = legPrice != null && legPrice > 0 ? Math.min(spot * rate, 0.125 * legPrice) : spot * rate;
  const intrinsic = Math.max(0, kind === 'call' ? spot - strike : strike - spot);
  return trade + (tteDays < 1 ? 0 : Math.min(spot * 0.00015, 0.125 * intrinsic));
}
const ORDER_FEE: Record<BookVenue, number> = { derive: 0.5, coincall: 0, hypercall: 0, callput: 0, deribit: 0, okx: 0, gate: 0, paradex: 0, aevo: 0 };

/** Exit codes (scheduled runs, deploy/options-arb-handcheck.sh): 0 all ✓, 1 a
 *  money field ✗ or an error, 3 nothing to check right now. Quote drift
 *  between the cycle and the fresh fetch is reported, never counted. */
let failures = 0;
class NothingToCheck extends Error {}

async function main() {
  const cfg = loadConfig();
  let pairKey = process.env.PAIR_KEY;
  if (!pairKey) {
    // Any live book-pair signal with a size (best score first), not just threshold opportunities.
    const { signals } = (await (await fetch(`${APP}/api/overview`)).json()) as { signals: any[] };
    signals.sort((a, b) => b.score - a.score);
    const pick = signals.find(
      (s) => BOOK_VENUES.includes(s.buyVenue) && BOOK_VENUES.includes(s.sellVenue) && s.maxExecutableSize > 0,
    );
    if (!pick) throw new NothingToCheck('no sized book-venue pair signal right now (set PAIR_KEY)');
    pairKey = pick.pairKey as string;
  }
  const { row, signal, usdtUsd } = (await (await fetch(`${APP}/api/pair?pairKey=${encodeURIComponent(pairKey)}`)).json()) as { row: any; signal: any; usdtUsd: number | null };
  if (!signal) throw new Error(`no live signal for ${pairKey}`);
  const buy = signal.buyVenue as BookVenue;
  const sell = signal.sellVenue as BookVenue;
  if (!BOOK_VENUES.includes(buy) || !BOOK_VENUES.includes(sell)) throw new Error(`${pairKey} is ${buy}→${sell}; use handcheck.ts for Olive pairs`);
  console.log(`verifying ${pairKey}: buy ${buy} · sell ${sell}`);

  const raw = async (v: BookVenue): Promise<RawQuote> =>
    v === 'derive'
      ? deriveRaw(row.underlying, row.expiryDate, row.legs.derive.instrumentId)
      : v === 'coincall'
        ? coincallRaw(row.underlying, row.legs.coincall.instrumentId)
        : v === 'hypercall'
          ? hypercallRaw(row.legs.hypercall.instrumentId)
          : v === 'callput'
            ? callputRaw(row.underlying, row.legs.callput.instrumentId)
            : v === 'okx'
              ? okxRaw(row.legs.okx.instrumentId)
              : v === 'gate'
                ? gateRaw(row.underlying, row.legs.gate.instrumentId)
                : v === 'paradex'
                  ? paradexRaw(row.legs.paradex.instrumentId)
                  : v === 'aevo'
                    ? aevoRaw(row.legs.aevo.instrumentId)
                    : deribitRaw(row.legs.deribit.instrumentId);
  const [freshB, freshS] = await Promise.all([raw(buy), raw(sell)]);
  // 1) Quote source: the fresh raw quote vs the quote the cycle used. RFQ
  //    makers re-quote every second or two, so allow drift; a wrong side,
  //    unit or instrument shows up as a gross miss.
  const drift = (label: string, fresh: number | null, cycle: number | null) => {
    if (fresh == null || cycle == null) return `${label}: fresh=${fresh} cycle=${cycle} ${fresh === cycle ? '✓' : '(null mismatch?)'}`;
    const rel = Math.abs(fresh - cycle) / Math.max(Math.abs(cycle), 1e-9);
    return `${label}: fresh=${fresh} cycle=${cycle} ${rel <= 0.02 ? `✓ (drift ${(rel * 100).toFixed(2)}%)` : `✗ ${(rel * 100).toFixed(2)}% off`}`;
  };
  const cycleQ = (v: BookVenue): RawQuote => {
    const q = row.legs[v].quote;
    return { bid: pos(q.bid), bidSize: n(q.bidSize), ask: pos(q.ask), askSize: n(q.askSize), mark: n(q.mark), index: pos(q.indexPrice) };
  };
  const bq = cycleQ(buy);
  const sq = cycleQ(sell);
  console.log(drift(`${buy} ask (source)`, freshB.ask, bq.ask));
  console.log(drift(`${sell} bid (source)`, freshS.bid, sq.bid));
  // 2) Money math: recomputed independently FROM the cycle's leg quotes, so
  //    every field must match exactly (quote drift is checked above).
  const pair = BOOK_VENUES.filter((v) => v === buy || v === sell);
  const ref = pair[0] === buy ? bq : sq; // first book venue in venue order (Derive first)
  const spot = ref.index ?? (bq.index ?? sq.index)!;
  const tau = Math.max(0, (row.expiryTs - signal.ts) / (365 * 86_400_000));
  const tteDays = tau * 365;
  const entry = bq.ask ?? bq.mark;
  const exit = sq.bid ?? sq.mark;
  const gross = entry != null && exit != null ? exit - entry : null;
  // Legs on different underlyings (wrapper_basis): the sell bid repriced at the buy leg's level at its own vol, floored
  // at 0; the level is each leg's forward when both publish one, else its index.
  const wrapped = [buy, sell].some((v) => row.legs[v].quote.flags?.includes('wrapper_basis'));
  const fB = pos(row.legs[buy].quote.forward);
  const fS = pos(row.legs[sell].quote.forward);
  // Derive's US500 / US100 / WTI settle on their future: that leg's level is always the forward (row 129).
  const onFuture = (v: BookVenue) => v === 'derive' && ['US500', 'US100', 'WTI'].includes(row.underlying);
  const both = fB != null && fS != null;
  const [lvlB, lvlS] = [both || onFuture(buy) ? fB : bq.index, both || onFuture(sell) ? fS : sq.index];
  let indexGap: number | null = null;
  if (wrapped && entry != null && exit != null && tau > 0 && lvlB != null && lvlS != null) {
    const base = { strike: row.strike, tauYears: tau, discountFactor: 1, kind: row.kind };
    const vol = impliedVol(exit, { ...base, forward: lvlS }) ?? n(row.legs[sell].quote.iv)!;
    indexGap = Math.max(0, bsPrice({ ...base, forward: lvlS, vol }) - bsPrice({ ...base, forward: lvlB, vol }));
  }
  // USD-settled against USDT-settled crypto (row 129), at the cycle's own USDT rate; the rate is read again below.
  const usdt = (v: BookVenue) =>
    v === 'coincall' ? !['SPY', 'QQQ'].includes(row.underlying) : v === 'gate' ? row.underlying !== 'WTI' : (v === 'hypercall' || v === 'callput') && ['BTC', 'ETH'].includes(row.underlying);
  if (!wrapped && usdt(buy) !== usdt(sell) && entry != null && exit != null && tau > 0 && usdtUsd != null) {
    const lvl = fS ?? fB ?? spot;
    const base = { strike: row.strike, tauYears: tau, discountFactor: 1, kind: row.kind, vol: n(row.legs[sell].quote.iv)! };
    indexGap = Math.max(0, bsPrice({ ...base, forward: lvl }) - bsPrice({ ...base, forward: usdt(sell) ? lvl * usdtUsd : lvl / usdtUsd }));
    const okx = (await (await fetch('https://www.okx.com/api/v5/market/index-tickers?instId=USDT-USD')).json()) as { data?: { idxPx?: string }[] };
    console.log(drift('USDT/USD (source)', n(okx.data?.[0]?.idxPx), usdtUsd));
  }
  const costs =
    feeOf(buy, entry, spot, row.underlying, row.kind, row.strike, tteDays, cfg.deriveTakerFeeBps, 'buy', cfg.hypercallFeeBps) +
    feeOf(sell, exit, spot, row.underlying, row.kind, row.strike, tteDays, cfg.deriveTakerFeeBps, 'sell', cfg.hypercallFeeBps);
  const collateral = row.kind === 'call' ? spot : row.strike;
  // Margin basis (row 108): long premium + the short's initial margin (Hypercall: its portfolio model at the
  // venue's mark IV; others: Derive's standard rule), capped at full collateral.
  const sellIv = row.legs[sell].quote.iv;
  const shortIm =
    exit == null ? null
      : sell === 'hypercall' && sellIv != null && sellIv > 0
        ? hypercallShortMargin({ spot, strike: row.strike, kind: row.kind, tauYears: tau, vol: sellIv }).imUsd
        : standardShortInitialMargin(row.underlying, row.kind, spot, row.strike, exit);
  const capitalBase = cfg.capitalBasis === 'margin' && shortIm != null ? Math.max(0, entry ?? 0) + Math.min(shortIm, collateral) : collateral;
  const capital = tau * 365 <= cfg.capitalFreeDays ? 0 : capitalBase * cfg.capitalBorrowRateApr * tau; // row 127
  const netAfterCapital = gross != null ? gross - (indexGap ?? 0) - costs - capital : null;
  // A quoted side with no published size (Callput) counts as size 0 — no clip total.
  const size = bq.ask != null && sq.bid != null ? Math.min(bq.askSize ?? 0, sq.bidSize ?? 0) : null;
  const total = size != null && size > 0 && netAfterCapital != null ? netAfterCapital * size - ORDER_FEE[buy] - ORDER_FEE[sell] : null;

  const cmp = (label: string, mine: number | null, theirs: number | null, tol: number) => {
    if (mine == null || theirs == null) {
      if (mine !== theirs) failures++;
      return `${label}: mine=${mine} theirs=${theirs} ${mine === theirs ? '✓' : '(null mismatch?)'}`;
    }
    const ok = Math.abs(mine - theirs) <= tol;
    if (!ok) failures++;
    return `${label}: mine=${mine.toFixed(4)} theirs=${theirs} ${ok ? '✓' : `✗ DIFF ${Math.abs(mine - theirs).toFixed(4)}`}`;
  };
  console.log(cmp('entryPrice', entry, signal.entryPriceUsdc, 0.02));
  console.log(cmp('exitPrice', exit, signal.exitPriceUsdc, 0.02));
  console.log(cmp('grossEdge', gross, signal.edgeUsdc, 0.02));
  console.log(cmp('indexGap', indexGap, signal.indexGapUsdc ?? null, 0.05));
  console.log(cmp('costs', costs, signal.costsUsdc, 0.02));
  console.log(cmp('capitalCost', capital, signal.capitalCostUsdc, 0.05));
  console.log(cmp('netAfterCapital', netAfterCapital, signal.netAfterCapitalUsdc, 0.05));
  console.log(cmp('maxSize', size, signal.maxExecutableSize, 0.01));
  console.log(cmp('totalNet', total, signal.totalNetUsdc, 1));
}

main()
  .then(() => {
    if (failures > 0) {
      console.error(`HANDCHECK MISMATCH: ${failures} field(s) ✗`);
      process.exitCode = 1;
    }
  })
  .catch((e) => {
    if (e instanceof NothingToCheck) {
      console.log(`HANDCHECK SKIPPED: ${e.message}`);
      process.exitCode = 3;
      return;
    }
    console.error('HANDCHECK FAILED:', e);
    process.exit(1);
  });
