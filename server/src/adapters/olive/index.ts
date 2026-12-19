import {
  fixedRatePremiumBps,
  oliveSurfaceMarkup,
  type IVSurfacePoint,
  type OliveDemandSurface,
  type OliveCurveShape,
  type OliveFixedRateSide,
  type OliveRateCurvePoint,
  type OptionInstrument,
  type OptionKind,
  type OptionQuote,
  type OptionsVenueAdapter,
  type Venue,
  type VenueHealth,
  type VenueMarketState,
  yearsBetween,
} from '@options-arb/shared';
import { HealthTracker } from '../../util';
import { OliveOnChainReader, getPythSpot, oliveStrikeBounds } from './onchain';
import { OliveRestClient } from './rest';
import { buildSyntheticAmmQuote } from './synth';
import { OLIVE_MARKET_FILE_BASE, fetchOliveMarketFile, isMarketFileFresh, type OliveMarketFileData } from './marketFile';
import type { OliveRealtimeClient, RealtimeHealth } from './realtime';
export type AmmQuoteResult =
  | { quote: OptionQuote }
  | { rejected: 'strike_out_of_olive_bounds' | 'beyond_max_tenor' | 'no_market_state' | 'no_vol' | 'wrapper_ratio_unknown' | 'wrapper_ratio_out_of_band' };

export interface OliveAdapterOptions {
  apiBase: string;
  apiKey: string;
  /** auto: REST health-check + on-chain values; rest: as auto (no market routes discovered yet); onchain: skip REST. */
  mode: 'auto' | 'rest' | 'onchain';
  staleMs: number;
  rpcUrl: string;
  tokenRateApr: number;
  usdcRateApr: number;
  /** Per-custody fixed rates (verified per-pool in Olive's UI); take precedence over the global pair. */
  rateOverrides: Record<string, { token: number; usdc: number }>;
  oliveMaxTenorDays: number;
  volOverrides: Record<string, number>;
  /** Strike band in sigmas; 0 = unbounded (live UI quotes to 2.5× spot). */
  strikeBoundSigmas: number;
  /** Optional realtime ticker stream (~1 s Stork spot); preferred over the
   * market-file spot while fresh. */
  realtime?: OliveRealtimeClient;
  realtimeMaxSpotAgeMs?: number;
  /** Curve shape above the kink (OLIVE_RATE_CURVE_SHAPE; DATA_SOURCES row 79). Default 'linear'. */
  curveShape?: OliveCurveShape;
  /** Underlying → Olive market symbol where they differ (TSLA → TSLAX, XAUT → PAXG). */
  symbolMap?: Record<string, string>;
}

const STATE_CACHE_TTL_MS = 10_000;
/** Surfaces move only on Olive option trades; a read failure reuses the last good copy this long. */
const SURFACE_CACHE_TTL_MS = 15_000;
export const SURFACE_MAX_AGE_MS = 120_000;
const MARKET_FILE_CACHE_TTL_MS = 10_000;
/**
 * A brief market-file outage reuses the last live vol, not the pins: live
 * vol drifted 0.446 → 0.467 (ETH) over 32 h in ≤0.005 steps, while the pins
 * sat 6.5 vols away (DATA_SOURCES row 51).
 */
export const LAST_LIVE_VOL_MAX_AGE_MS = 15 * 60_000;

/** Model vol for one state build: live file → recent live → pinned/on-chain. */
export function pickModelVol(
  fileVol: number | null | undefined,
  lastLive: { vol: number; ts: number } | undefined,
  fallback: { vol: number | null } | { reason: string } | null,
  now: number,
): { vol: number | null; caveat: string } {
  if (fileVol != null) return { vol: fileVol, caveat: 'model_vol_live' };
  if (lastLive && now - lastLive.ts <= LAST_LIVE_VOL_MAX_AGE_MS) return { vol: lastLive.vol, caveat: 'model_vol_last_live' };
  if (fallback && 'vol' in fallback && fallback.vol != null) return { vol: fallback.vol, caveat: 'model_vol_manual_override' };
  if (fallback && 'reason' in fallback) return { vol: null, caveat: `model_vol_unavailable_${fallback.reason}` };
  return { vol: null, caveat: 'model_vol_unavailable_oracle_error' };
}

/**
 * Olive data adapter.
 *
 * Olive is an AMM: there is no discrete chain or order book to fetch. The
 * adapter therefore exposes market state (spot + per-asset model vol via
 * permissionless on-chain reads) and produces deterministic synthetic quotes
 * at arbitrary (strike, expiry, kind) within the live bounds. If/when the
 * backend REST API grows market-data routes (probe-olive.ts tracks this),
 * getInstruments/getTickers can be populated without downstream changes.
 */
export class OliveAdapter implements OptionsVenueAdapter {
  readonly venue: Venue = 'olive';

  private readonly rest: OliveRestClient | null;
  private readonly onchain: OliveOnChainReader;
  private readonly restHealth: HealthTracker;
  private readonly onchainHealth: HealthTracker;
  private readonly opts: OliveAdapterOptions;
  private stateCache = new Map<string, { ts: number; state: VenueMarketState }>();
  private restPing: { ts: number; ok: Promise<boolean> } | null = null;
  private marketFileCache = new Map<string, { ts: number; data: OliveMarketFileData | null }>();
  /** Underlyings whose last fetched market file was frozen (asOf too old). */
  private staleMarketFiles = new Set<string>();
  private lastDetail: string | null = null;
  private lastLiveVol = new Map<string, { vol: number; ts: number }>();
  /** True when at least one underlying's vol comes from the live market file. */
  private volLive = false;

  private surfaceCache = new Map<string, { ts: number; okTs: number | null; surface: OliveDemandSurface | null }>();

  /** A pool's demand surface (row 99), 15s-cached; `ok` false when no read succeeded within SURFACE_MAX_AGE_MS. */
  private async getDemandSurface(pool: string): Promise<{ ok: boolean; surface: OliveDemandSurface | null }> {
    const now = Date.now();
    const cached = this.surfaceCache.get(pool);
    if (cached && now - cached.ts < SURFACE_CACHE_TTL_MS) return { ok: cached.okTs != null && now - cached.okTs <= SURFACE_MAX_AGE_MS, surface: cached.surface };
    try {
      const surface = await this.onchain.readDemandSurface(pool);
      this.surfaceCache.set(pool, { ts: now, okTs: now, surface });
      return { ok: true, surface };
    } catch {
      const okTs = cached?.okTs ?? null;
      this.surfaceCache.set(pool, { ts: now, okTs, surface: cached?.surface ?? null });
      return { ok: okTs != null && now - okTs <= SURFACE_MAX_AGE_MS, surface: cached?.surface ?? null };
    }
  }

  /** Surface + its depth basis for a market file (spot: the price held coin is valued at). */
  private surfaceState(
    file: OliveMarketFileData,
    ds: { ok: boolean; surface: OliveDemandSurface | null },
    spot: number | null,
  ): NonNullable<VenueMarketState['oliveDemandSurface']> {
    const heldUsd = file.underlyingOwned != null && file.usdcOwnedUsd != null && spot != null
      ? { calls: file.underlyingOwned * spot, puts: file.usdcOwnedUsd }
      : null;
    return { status: ds.ok ? 'live' : 'unavailable', surface: ds.ok ? ds.surface : null, heldUsd };
  }

  /** Live market-state file (their frontend's own source), 10s-cached. */
  private async getMarketFile(underlying: string): Promise<OliveMarketFileData | null> {
    const cached = this.marketFileCache.get(underlying);
    if (cached && Date.now() - cached.ts < MARKET_FILE_CACHE_TTL_MS) return cached.data;
    const fetched = await fetchOliveMarketFile(OLIVE_MARKET_FILE_BASE, this.oliveSymbol(underlying), 8000, this.opts.curveShape ?? 'linear').catch(() => null);
    // A frozen file must not feed spot/vol/custody as if live — drop it so
    // every consumer takes the on-chain/Pyth fallback path instead.
    const stale = fetched != null && !isMarketFileFresh(fetched, Date.now());
    if (stale) this.staleMarketFiles.add(underlying);
    else this.staleMarketFiles.delete(underlying);
    const data = stale ? null : fetched;
    this.marketFileCache.set(underlying, { ts: Date.now(), data });
    if (data) this.volLive = true;
    return data;
  }

  /** Live pool available-liquidity proxy from the market file (USD), or null. */
  async getPoolLiquidityUsd(underlying: string): Promise<number | null> {
    const data = await this.getMarketFile(underlying).catch(() => null);
    return data?.liquidityUsd ?? null;
  }

  /** Synchronous variant over the 10s cache — no fetch. */
  getCachedLiquidity(underlying: string): number | null {
    const cached = this.marketFileCache.get(underlying.toUpperCase());
    return cached?.ts && Date.now() - cached.ts < 60_000 ? cached?.data?.liquidityUsd ?? null : null;
  }

  /**
   * Live per-custody capacity over the 10s cache — no fetch. Calls are capped
   * by free underlying custody (units), puts by free USDC (÷ strike). `owned`
   * values enable post-execution utilization math (fills move the borrow
   * rate — the curve is convex near 100%). Null when the market file is
   * stale or omits the custody snapshot.
   */
  getCachedCapacity(
    underlying: string,
  ): {
    underlyingFree: number | null;
    usdcFreeUsd: number | null;
    underlyingOwned?: number | null;
    usdcOwnedUsd?: number | null;
    tokenCurve?: OliveRateCurvePoint[] | null;
    usdcCurve?: OliveRateCurvePoint[] | null;
    tokenFixedRate?: OliveFixedRateSide | null;
    usdcFixedRate?: OliveFixedRateSide | null;
    curveShape?: OliveCurveShape;
    demandSurface?: VenueMarketState['oliveDemandSurface'];
  } | null {
    const cached = this.marketFileCache.get(underlying.toUpperCase());
    if (!cached?.ts || Date.now() - cached.ts > 60_000) return null;
    const d = cached.data;
    if (!d || (d.underlyingFree == null && d.usdcFreeUsd == null)) return null;
    return {
      underlyingFree: d.underlyingFree,
      usdcFreeUsd: d.usdcFreeUsd,
      underlyingOwned: d.underlyingOwned,
      usdcOwnedUsd: d.usdcOwnedUsd,
      tokenCurve: d.curves?.token ?? null,
      usdcCurve: d.curves?.usdc ?? null,
      tokenFixedRate: d.fixedRate?.token ?? null,
      usdcFixedRate: d.fixedRate?.usdc ?? null,
      curveShape: d.curveShape,
      demandSurface: this.getCachedState(underlying)?.oliveDemandSurface ?? null,
    };
  }

  isVolLive(): boolean {
    return this.volLive;
  }

  /** Realtime socket status for health reporting (null when disabled). */
  getRealtimeHealth(): RealtimeHealth | null {
    return this.opts.realtime?.healthSummary() ?? null;
  }

  /** Subscribe to realtime spot ticks — returns an unsubscribe fn. */
  onSpot(cb: (tick: { asset: string; price: number; prevPrice: number | null }) => void): () => void {
    const client = this.opts.realtime;
    if (!client) return () => undefined;
    client.on('spot', cb);
    return () => client.off('spot', cb);
  }

  /** Per-custody fixed rates for an asset (fallback: the global pair). */
  /** Olive's own market symbol for an underlying (feeds, oracles and files are keyed by it). */
  private oliveSymbol(underlying: string): string {
    const u = underlying.toUpperCase();
    return this.opts.symbolMap?.[u] ?? u;
  }

  private ratesFor(underlying: string): { tokenApr: number; usdcApr: number } {
    const u = underlying.toUpperCase();
    const o = this.opts.rateOverrides[u];
    if (o) return { tokenApr: o.token, usdcApr: o.usdc };
    return { tokenApr: this.opts.tokenRateApr, usdcApr: this.opts.usdcRateApr };
  }

  constructor(opts: OliveAdapterOptions) {
    this.opts = opts;
    this.rest = opts.mode === 'onchain' ? null : new OliveRestClient(opts.apiBase, opts.apiKey);
    this.onchain = new OliveOnChainReader(opts.rpcUrl);
    this.restHealth = new HealthTracker('olive', 'olive:rest', opts.staleMs);
    this.onchainHealth = new HealthTracker('olive', 'olive:onchain', opts.staleMs * 3);
  }

  /** No discrete chain (AMM continuum) until REST market routes are discovered. */
  async getInstruments(_underlying: string): Promise<OptionInstrument[]> {
    return [];
  }

  async getTickers(_underlying: string, _expiryDate: string): Promise<OptionQuote[]> {
    return [];
  }

  async getTicker(_instrumentId: string): Promise<OptionQuote | null> {
    return null;
  }

  /**
   * Spot (Pyth → on-chain oracle lastPrice) + model vol. The on-chain
   * volatility keeper is inactive since Olive's 2026-09-19 redeploy, so model
   * vol currently comes only from an explicit OLIVE_VOL_OVERRIDES entry; the
   * state carries that as a caveat so the UI can explain it. REST is probed
   * for health/indexer status only — no market-data routes documented yet
   * (DATA_SOURCES.md §2a).
   */
  async getMarketState(underlying: string): Promise<VenueMarketState | null> {
    const cached = this.stateCache.get(underlying);
    const rtTick = this.opts.realtime?.getSpot(underlying.toUpperCase()) ?? null;
    // Bust the cache when the realtime stream has moved away from the price
    // the cached state was built on (fast markets must not serve 10s-old spot).
    const movedSinceCache =
      cached && rtTick && cached.state.spot != null
        ? Math.abs(rtTick.price - cached.state.spot) / cached.state.spot > 0.0005
        : false;
    if (cached && !movedSinceCache && Date.now() - cached.ts < STATE_CACHE_TTL_MS) return cached.state;

    const caveats: string[] = [];
    if (this.rest) {
      // One ping serves every underlying for STATE_CACHE_TTL_MS (it was one per underlying per cycle).
      if (!this.restPing || Date.now() - this.restPing.ts >= STATE_CACHE_TTL_MS) {
        const rest = this.rest;
        this.restPing = {
          ts: Date.now(),
          ok: rest.health().then(
            () => (this.restHealth.ok(), true),
            (e) => (this.restHealth.fail(e), false),
          ),
        };
      }
      if (!(await this.restPing.ok)) caveats.push('rest_unreachable');
    }

    const u = underlying.toUpperCase();

    // Priority 1: the live market-state file (their frontend's own source —
    // live projected vol, live Stork spot, live pool AUM). Falls back to the
    // on-chain reader + Pyth + pinned overrides when unreachable.
    const file = await this.getMarketFile(u).catch(() => null);
    if (this.staleMarketFiles.has(u)) caveats.push('market_file_stale');
    const [pythSpot, volResult] = await Promise.all([
      file?.spot != null ? Promise.resolve(null) : getPythSpot(this.oliveSymbol(u)).catch(() => null),
      file?.vol != null ? Promise.resolve(null) : this.onchain.readModelVol(this.oliveSymbol(u), this.opts.volOverrides[u]).catch(() => null),
    ]);

    const oracle = volResult?.oracle;
    // Spot priority: realtime socket (~1 s) → market file (~5 s) → Pyth →
    // on-chain oracle lastPrice (stale-flagged).
    const rt = this.opts.realtime?.getSpot(this.oliveSymbol(u));
    let spot = rt?.price ?? file?.spot ?? pythSpot;
    if (rt) caveats.push('spot_realtime_socket');
    if (spot == null && oracle?.lastPrice != null) {
      spot = oracle.lastPrice;
      caveats.push(oracle.fresh ? 'spot_from_onchain_oracle' : 'spot_from_stale_onchain_oracle');
    }
    if (file?.vol != null) this.lastLiveVol.set(u, { vol: file.vol, ts: Date.now() });
    const picked = pickModelVol(file?.vol, this.lastLiveVol.get(u), volResult, Date.now());
    const vol = picked.vol;
    caveats.push(picked.caveat);

    if (file) this.onchainHealth.ok();
    else if (volResult != null) this.onchainHealth.ok();
    else this.onchainHealth.fail(new Error('market file + on-chain read failed'));

    // Pricing rates: live from the market file's per-custody borrow curves
    // at current utilization (their UI's "Fixed Rate (L/S)") when present;
    // the config pins are the fallback.
    const liveRates = file?.rates ?? null;
    if (liveRates) caveats.push('rates_live');
    const withOwned = (side: OliveFixedRateSide | null | undefined, owned: number | null | undefined) =>
      side && owned != null && owned > 0 ? { ...side, owned } : null;
    const oliveFixedRate = liveRates && file
      ? { token: withOwned(file.fixedRate?.token, file.underlyingOwned), usdc: withOwned(file.fixedRate?.usdc, file.usdcOwnedUsd) }
      : null;
    if (oliveFixedRate?.token || oliveFixedRate?.usdc) caveats.push('fixed_rate_premium_live');

    // Demand surface (row 99): quotes are priced at the markup standing at their point.
    let oliveDemandSurface: VenueMarketState['oliveDemandSurface'] = null;
    if (file?.poolAddress) {
      oliveDemandSurface = this.surfaceState(file, await this.getDemandSurface(file.poolAddress), spot ?? null);
      caveats.push(oliveDemandSurface.status === 'live' ? 'demand_surface_live' : 'demand_surface_unavailable');
    }

    const state: VenueMarketState = {
      venue: 'olive',
      underlying: u,
      spot,
      modelVol: vol,
      tokenRateApr: liveRates?.tokenApr ?? this.ratesFor(u).tokenApr,
      usdcRateApr: liveRates?.usdcApr ?? this.ratesFor(u).usdcApr,
      oliveFixedRate,
      oliveDemandSurface,
      ts: Date.now(),
      source: file ? 'olive:market-file(live)' : this.rest ? 'olive:rest-health+onchain' : 'olive:onchain',
      caveats,
    };
    {
      const { tokenApr, usdcApr } = this.ratesFor(u);
      if (!liveRates && tokenApr === 0 && usdcApr === 0) state.caveats?.push('rates_unknown_priced_flat');
    }

    this.stateCache.set(underlying, { ts: Date.now(), state });
    // An underlying Olive doesn't list (no market file, no vol-oracle account) is not an Olive data gap:
    // it must not set the health detail, or whichever such underlying a cycle prices last marks Olive stale.
    const unlisted = file == null && volResult != null && volResult.vol == null && volResult.reason === 'no_account';
    if (!unlisted) this.lastDetail = caveats.join(', ') || null;
    return state;
  }

  /** Flat vol "surface" — honest representation of Olive's single per-asset σ. */
  async getIVSurface(underlying: string): Promise<IVSurfacePoint[]> {
    const state = await this.getMarketState(underlying);
    if (!state?.spot || state.modelVol == null) return [];
    const points: IVSurfacePoint[] = [];
    for (let i = 0; i <= 20; i++) {
      const strike = state.spot * (0.65 + (0.7 * i) / 20);
      points.push({
        venue: 'olive',
        underlying,
        expiryTs: 0,
        strike: Math.round(strike * 100) / 100,
        iv: state.modelVol,
        forward: state.spot,
        source: 'olive:model-vol',
      });
    }
    return points;
  }

  getCachedState(underlying: string): VenueMarketState | null {
    const cached = this.stateCache.get(underlying);
    if (!cached || Date.now() - cached.ts > this.opts.staleMs) return null;
    return cached.state;
  }

  /** Rates for pricing: the state's rates (live borrow-curve when the market
   * file is reachable — getMarketState resolves them) with the config pins
   * as the fallback. */
  private pricingRates(underlying: string, state: VenueMarketState | null): { tokenApr: number; usdcApr: number } {
    if (state?.tokenRateApr != null && state?.usdcRateApr != null) {
      return { tokenApr: state.tokenRateApr, usdcApr: state.usdcRateApr };
    }
    return this.ratesFor(underlying);
  }

  /**
   * Zero-size fixed rates for a tenor: the variable rates plus each side's
   * fixed-rate premium at that tenor (docs interest-rates; DATA_SOURCES row 78).
   * Without live fixed-rate state, the variable rates alone (the prior model).
   */
  private tenorRates(underlying: string, state: VenueMarketState | null, tauYears: number): { tokenApr: number; usdcApr: number } {
    const base = this.pricingRates(underlying, state);
    const fr = state?.oliveFixedRate;
    if (!fr) return base;
    const tSeconds = tauYears * 365 * 86_400;
    return {
      tokenApr: base.tokenApr + (fr.token ? fixedRatePremiumBps(fr.token, fr.token.owned, tSeconds) / 10_000 : 0),
      usdcApr: base.usdcApr + (fr.usdc ? fixedRatePremiumBps(fr.usdc, fr.usdc.owned, tSeconds) / 10_000 : 0),
    };
  }

  /** Live quotable strike band for an expiry, or null when unbounded. */
  getBounds(underlying: string, expiryTs: number, now = Date.now()): { lower: number; upper: number } | null {
    if (this.opts.strikeBoundSigmas <= 0) return null;
    const state = this.getCachedState(underlying);
    if (!state?.spot || state.modelVol == null) return null;
    const tau = yearsBetween(now, expiryTs);
    return oliveStrikeBounds(state.spot, state.modelVol, tau, this.tenorRates(underlying, state, tau), this.opts.strikeBoundSigmas);
  }

  /** Deterministic AMM quote at an arbitrary grid point. */
  getAmmQuote(
    underlying: string,
    strike: number,
    expiryTs: number,
    kind: OptionKind,
    now = Date.now(),
    stateOverride?: VenueMarketState | null,
  ): AmmQuoteResult {
    const state = stateOverride ?? this.getCachedState(underlying);
    if (!state || state.spot == null) return { rejected: 'no_market_state' };
    if (state.modelVol == null) return { rejected: 'no_vol' };
    const tau = yearsBetween(now, expiryTs);
    if (tau * 365 > this.opts.oliveMaxTenorDays) return { rejected: 'beyond_max_tenor' };
    const rates = this.tenorRates(underlying, state, tau);
    if (this.opts.strikeBoundSigmas > 0) {
      const bounds = oliveStrikeBounds(state.spot, state.modelVol, tau, rates, this.opts.strikeBoundSigmas);
      if (strike < bounds.lower || strike > bounds.upper) {
        return { rejected: 'strike_out_of_olive_bounds' };
      }
    }
    // The surface multiplies the oracle vol; the strike band above stays on the oracle vol (Olive's own check).
    const ds = state.oliveDemandSurface;
    const side = ds?.surface ? (kind === 'call' ? ds.surface.calls : ds.surface.puts) : null;
    const heldUsd = ds?.heldUsd ? (kind === 'call' ? ds.heldUsd.calls : ds.heldUsd.puts) : null;
    const unknown = ds?.status === 'unavailable' || (side != null && heldUsd == null);
    const markup = side && heldUsd != null
      ? oliveSurfaceMarkup(side, { isCall: kind === 'call', strike, spot: state.spot, vol: state.modelVol, expiresAtSec: expiryTs / 1000, heldUsd }, now / 1000)
      : 0;
    const quote = buildSyntheticAmmQuote({
      underlying,
      strike,
      expiryTs,
      kind,
      spot: state.spot,
      vol: state.modelVol * (1 + markup),
      tokenRateApr: rates.tokenApr,
      usdcRateApr: rates.usdcApr,
      now,
    });
    if (markup > 0) quote.oliveSurfaceMarkup = markup;
    if (unknown) quote.flags = [...(quote.flags ?? []), 'demand_surface_unknown'];
    return { quote };
  }

  getHealth(): VenueHealth {
    const rest = this.restHealth.snapshot();
    const onchain = this.onchainHealth.snapshot();
    if (this.opts.mode === 'onchain') return this.decorate(onchain);
    if (this.rest == null) return this.decorate(onchain);
    // In auto mode the on-chain path is the value source; REST is advisory.
    // A live RPC read that still yields no model vol is a data gap, not an
    // outage — report 'stale' with the reason in detail.
    const status =
      onchain.status === 'ok' && this.lastDetail?.includes('model_vol_unavailable')
        ? 'stale'
        : onchain.status === 'ok'
          ? 'ok'
          : onchain.status === 'unknown'
            ? rest.status
            : onchain.status;
    return {
      venue: 'olive',
      source: 'olive:onchain(+rest)',
      status,
      lastSuccessTs: onchain.lastSuccessTs ?? rest.lastSuccessTs,
      lastError: onchain.lastError ?? rest.lastError,
      detail: `onchain:${onchain.status} rest:${rest.status}${this.lastDetail ? ` — ${this.lastDetail}` : ''}`,
    };
  }

  private decorate(h: VenueHealth): VenueHealth {
    return { ...h, detail: this.lastDetail ?? h.detail };
  }

  getDetailedHealth(): { rest: VenueHealth; onchain: VenueHealth } {
    return { rest: this.restHealth.snapshot(), onchain: this.onchainHealth.snapshot() };
  }
}
