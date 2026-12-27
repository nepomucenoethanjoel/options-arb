import { join } from 'node:path';
import { loadConfig, type ExtraVenue } from './config';
import type { OptionsVenueAdapter } from '@options-arb/shared';
import { DeriveAdapter } from './adapters/derive';
import { CoincallAdapter } from './adapters/coincall';
import { HypercallAdapter } from './adapters/hypercall';
import { CallputAdapter } from './adapters/callput';
import { DeribitAdapter } from './adapters/deribit';
import { OkxAdapter } from './adapters/okx';
import { GateAdapter } from './adapters/gate';
import { ParadexAdapter } from './adapters/paradex';
import { AevoAdapter } from './adapters/aevo';
import { OlivePoolWatcher } from './olivePools';
import { UsdtRate } from './usdtRate';
import { CallputRecorder } from './callputRecorder';
import { FlipWatch } from './rfqFlips';
import { RfqPrints } from './rfqPrints';
import { OliveAdapter } from './adapters/olive';
import { OliveRealtimeClient } from './adapters/olive/realtime';
import { SqliteStorage } from './storage/sqlite';
import { Orchestrator, type CyclePayload } from './scheduler';
import { Alerter } from './alerts';
import { buildServer } from './api/server';
import { ContractWatcher, hypercallChecks } from './contractWatch';
import { LISTING_VENUES, ListingWatcher, type ListingVenue } from './listingWatch';

async function main(): Promise<void> {
  const cfg = loadConfig();

  const storage = new SqliteStorage(join(cfg.dataDir, 'options-arb.db'));
  const derive = new DeriveAdapter({
    baseUrl: cfg.deriveBaseUrl,
    legacyUrl: cfg.deriveLegacyUrl,
    bookSource: cfg.deriveBookSource,
  });
  const oliveRealtime = cfg.oliveRealtimeEnabled
    ? new OliveRealtimeClient({
        url: cfg.oliveRealtimeUrl,
        maxSpotAgeMs: cfg.oliveRealtimeMaxSpotAgeMs,
      })
    : undefined;
  const olive = new OliveAdapter({
    apiBase: cfg.oliveApiBase,
    apiKey: cfg.oliveApiKey,
    mode: cfg.oliveMode,
    staleMs: cfg.oliveStaleMs,
    rpcUrl: cfg.solanaRpcUrl,
    tokenRateApr: cfg.oliveTokenRateApr,
    usdcRateApr: cfg.oliveUsdcRateApr,
    rateOverrides: cfg.oliveRateOverrides,
    oliveMaxTenorDays: cfg.oliveMaxTenorDays,
    volOverrides: cfg.oliveVolOverrides,
    symbolMap: cfg.oliveSymbolMap,
    strikeBoundSigmas: cfg.oliveStrikeBoundSigmas,
    curveShape: cfg.oliveRateCurveShape,
    realtime: oliveRealtime,
    realtimeMaxSpotAgeMs: cfg.oliveRealtimeMaxSpotAgeMs,
  });
  const extraAdapters: Record<ExtraVenue, () => OptionsVenueAdapter> = {
    coincall: () => new CoincallAdapter(cfg.coincallBaseUrl),
    hypercall: () => new HypercallAdapter(cfg.hypercallBaseUrl),
    callput: () => new CallputAdapter(cfg.callputFeedUrl, cfg.callputMinIntervalMs),
    deribit: () => new DeribitAdapter(cfg.deribitBaseUrl),
    okx: () => new OkxAdapter(cfg.okxBaseUrl),
    gate: () => new GateAdapter(cfg.gateBaseUrl),
    paradex: () => new ParadexAdapter(cfg.paradexBaseUrl),
    aevo: () => new AevoAdapter(cfg.aevoBaseUrl),
  };
  const extraVenues = cfg.extraVenues.map((v) => extraAdapters[v]());
  const alerter = new Alerter(cfg);
  const listingWatch = cfg.listingWatch
    ? new ListingWatcher({
        stateFile: join(cfg.dataDir, 'listing-watch.json'),
        venues: LISTING_VENUES.filter((v) => cfg.listingWatchVenues.includes(v)) as ListingVenue[],
        tracked: cfg.underlyings,
        listingIntervalMs: cfg.listingWatchMs,
        minStrikes: cfg.volGapMinStrikes,
        minVolGap: cfg.volGapMinVols,
        minCrossPct: cfg.volGapMinCrossPct,
        sustainCycles: cfg.volGapSustainCycles,
        cooldownMs: cfg.volGapCooldownMs,
        maxLogMoneyness: cfg.volGapMaxLogMoneyness,
        notify: (t) => alerter.notify(t),
      })
    : null;
  const orchestrator = new Orchestrator(cfg, derive, olive, storage, alerter, extraVenues, listingWatch ?? undefined, new UsdtRate());
  const olivePools = cfg.olivePoolWatch
    ? new OlivePoolWatcher({ thresholdUsd: cfg.olivePoolAlertUsd, sweepIntervalMs: cfg.olivePoolSweepMs, tracked: cfg.underlyings, sessionBound: cfg.stockUnderlyings, notify: (t) => alerter.notify(t), spacingMs: 500 })
    : null;
  const callputFills = cfg.callputRecorder
    ? new CallputRecorder({ rpcUrl: cfg.callputRpcUrl, feedUrl: cfg.callputFeedUrl, file: join(cfg.dataDir, 'callput-fills.jsonl'), pollMs: cfg.callputRecorderPollMs })
    : null;
  const contractWatch = cfg.contractWatch
    ? new ContractWatcher({ venue: 'Hypercall', rpcUrl: cfg.hyperEvmRpcUrl, checks: hypercallChecks(cfg.contractWatchSafeNonce), stateFile: join(cfg.dataDir, 'contract-watch-hypercall.json'), intervalMs: cfg.contractWatchMs, notify: (t) => alerter.notify(t) })
    : null;
  const okxAdapter = extraVenues.find((a): a is OkxAdapter => a instanceof OkxAdapter);
  const rfqPrints = cfg.rfqPrints
    ? new RfqPrints({
        derive,
        okx: okxAdapter,
        deriveUnderlyings: () => orchestrator.venueUnderlyings('derive'),
        spots: () => orchestrator.latest?.spots ?? {},
        pairKeyFor: (venue, id) => orchestrator.pairKeyFor(venue, id),
      })
    : null;
  const flips = cfg.rfqPrints ? new FlipWatch({ source: derive, alertMinUsdc: cfg.flipAlertMinUsdc, notify: (t) => alerter.notify(t) }) : null;
  if (flips) {
    // After the cycle's broadcast, off its stack: a slow fills read never holds a cycle.
    orchestrator.on('cycle', () => {
      setImmediate(() => {
        flips.observe(orchestrator.fullRows.values(), orchestrator.pricing()).catch((err) => {
          console.warn('[flips] failed:', err instanceof Error ? err.message : err);
        });
      });
    });
  }
  const app = await buildServer({ cfg, orchestrator, storage, olive, olivePools: olivePools ?? undefined, callputFills: callputFills ?? undefined, contractWatch: contractWatch ?? undefined, listingWatch: listingWatch ?? undefined, rfqPrints: rfqPrints ?? undefined, flips: flips ?? undefined });

  await app.listen({ port: cfg.port, host: cfg.host });
  console.log(`[options-arb] API + WS listening on http://${cfg.host}:${cfg.port}`);
  console.log(`[options-arb] underlyings=${cfg.underlyings.join(',')} venues=derive,olive${cfg.extraVenues.map((v) => `,${v}`).join('')} poll=${cfg.pollIntervalMs}ms threshold=${cfg.ivSpreadThresholdVols} vol pts`);
  if (cfg.alertsEnabled && cfg.alertWebhookUrl) {
    console.log(`[options-arb] webhook alerts enabled (cooldown ${cfg.alertCooldownMs}ms)`);
  }

  orchestrator.start();
  oliveRealtime?.start();
  olivePools?.start();
  callputFills?.start();
  contractWatch?.start();
  listingWatch?.start();
  rfqPrints?.start();
  if (oliveRealtime) {
    console.log(
      `[options-arb] olive realtime stream on (${cfg.oliveRealtimeUrl}), early re-price trigger ${cfg.oliveRealtimeSpotTriggerPct}%`,
    );
  }
  // The first cycle populates data; log when it lands.
  orchestrator.once('cycle', (payload: CyclePayload) => {
    console.log(
      `[options-arb] first cycle done in ${payload.durationMs}ms: ${payload.rows.length} rows, ${payload.signals.filter((s) => s.isOpportunity).length} opportunities`,
    );
    // Warm the Episodes tab's default (7-day) summary: its first scan after a restart took ~13 s on the
    // VPS, and every deploy restarts. The scan yields to the event loop between pages.
    const t0 = Date.now();
    void app
      .inject({ url: '/api/episodes/summary?days=7' })
      .then((r) => console.log(`[options-arb] episode summary warmed in ${Date.now() - t0}ms (HTTP ${r.statusCode})`))
      .catch(() => {});
  });

  const shutdown = async () => {
    console.log('[options-arb] shutting down…');
    orchestrator.stop();
    oliveRealtime?.stop();
    olivePools?.stop();
    callputFills?.stop();
    contractWatch?.stop();
    listingWatch?.stop();
    rfqPrints?.stop();
    try {
      await app.close();
    } catch {
      // ignore
    }
    storage.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[options-arb] fatal:', err);
  process.exit(1);
});
