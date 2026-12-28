import { existsSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import compress from '@fastify/compress';
import fastifyStatic from '@fastify/static';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import type WebSocket from 'ws';
import Fastify, { type FastifyInstance } from 'fastify';
import { honestTotalNetUsdc, isHeadlineProfitable, isTwoLegExecutable, type RfqFlip, type RfqPrint, type Signal, type SignalKpis, type VenueHealthSnapshot } from '@options-arb/shared';
import type { AppConfig } from '../config';
import { findMakerQuoteHits } from '../alerts';
import { flickerGapMs, summarizeStoredEpisodes } from '../episodes';
import type { OlivePoolSnapshot } from '../olivePools';
import { passesVolGap, type ListingWatchSnapshot } from '../listingWatch';
import { summarizeCallputFills, type CallputFillRecord } from '../callputRecorder';
import { summarizeRfqPrints } from '../rfqPrints';
import type { Orchestrator } from '../scheduler';
import type { Storage } from '../storage';

export interface ApiDeps {
  cfg: AppConfig;
  orchestrator: Orchestrator;
  storage: Storage;
  olive?: {
    getRealtimeHealth(): RealtimeHealthLike | null;
  };
  olivePools?: { latest(): OlivePoolSnapshot[] };
  callputFills?: { latest(limit?: number): CallputFillRecord[]; lastError: string | null };
  contractWatch?: { snapshot(): { venue: string; values: Record<string, string>; lastPollAt: number | null; lastError: string | null } };
  listingWatch?: { snapshot(): ListingWatchSnapshot };
  flips?: { latest(): { ts: number | null; flips: RfqFlip[]; lastError: string | null } };
  rfqPrints?: { list(underlying?: string | null): RfqPrint[]; lastPollAt: number | null; lastError: { derive: string | null; okx: string | null } };
}

type RealtimeHealthLike = {
  status: string;
  statusSinceMs?: number;
  lastFrameAgeMs: number | null;
  tickerSilenceMs?: number | null;
  assets: string[];
};

/** How long a computed /api/episodes/summary is reused. */
const EPISODE_SUMMARY_CACHE_MS = 30_000;

/** A realtime stream not live — or live but delivering no prices — for this long degrades health. */
const REALTIME_DEGRADED_AFTER_MS = 120_000;

export interface HealthRollup {
  status: 'ok' | 'starting' | 'degraded';
  reasons: string[];
  /** Problems on additional venues: visible, but they don't degrade the app
   *  (a restart can't fix another venue's outage; core pricing still works). */
  warnings: string[];
}

/** Venues the app cannot work without; anything else only warns. */
const CORE_VENUES = new Set(['derive', 'olive']);

/**
 * One verdict over everything that silently erodes the numbers: venue
 * health, cycle age, the realtime stream, and a frozen market file. A
 * 200 from /api/health alone said nothing about any of these.
 */
export function buildHealthRollup(input: {
  health: VenueHealthSnapshot | null;
  realtime: RealtimeHealthLike | null;
  oliveCaveats: string[];
  pollIntervalMs: number;
  now: number;
}): HealthRollup {
  const { health, realtime, now } = input;
  if (!health) return { status: 'starting', reasons: ['no_cycle_yet'], warnings: [] };
  const reasons: string[] = [];
  const warnings: string[] = [];
  for (const v of CORE_VENUES) {
    const st = health.venues[v as keyof typeof health.venues]?.status;
    if (st !== 'ok') reasons.push(`${v}_${st ?? 'unknown'}`);
  }
  for (const [v, h] of Object.entries(health.venues)) {
    if (!CORE_VENUES.has(v) && h?.status !== 'ok') warnings.push(`${v}_${h?.status ?? 'unknown'}`);
  }
  if (health.lastCycleMs != null && now - health.lastCycleMs > 3 * input.pollIntervalMs) {
    reasons.push(`cycle_stale_${Math.round((now - health.lastCycleMs) / 1000)}s`);
  }
  if (realtime && realtime.status !== 'stopped') {
    const since = realtime.statusSinceMs;
    const statusStuck =
      realtime.status !== 'live' && (since == null || now - since > REALTIME_DEGRADED_AFTER_MS);
    if (statusStuck) {
      reasons.push(`realtime_${realtime.status}${since != null ? `_${Math.round((now - since) / 1000)}s` : ''}`);
    } else if (realtime.tickerSilenceMs != null && realtime.tickerSilenceMs > REALTIME_DEGRADED_AFTER_MS) {
      // Status alone is not enough: a reconnect loop resets statusSinceMs every cycle.
      reasons.push(`realtime_no_ticker_${Math.round(realtime.tickerSilenceMs / 1000)}s`);
    }
  }
  if (input.oliveCaveats.includes('market_file_stale')) reasons.push('market_file_stale');
  return { status: reasons.length ? 'degraded' : 'ok', reasons, warnings };
}

/**
 * Cross-asset KPI digest — the header, KPI strip and top clips rendered
 * without shipping every underlying's signals over the WS. Mirrors the
 * client-side logic this replaces: executable-direction clips headline,
 * LP-only rows are the fallback headline, closest = best non-profitable
 * executable-direction row on a clean book.
 */
export function buildKpis(signals: Signal[]): SignalKpis {
  // Headline honesty: only rows whose honest clip total (marginal-fill
  // expected when priced, else quote) is positive on a clean book count —
  // a quote-profitable row the fill model prices at a loss, or one with
  // untradeable/distorted prices, stays in the table but out of the headline.
  const honestTotal = (s: Signal): number => honestTotalNetUsdc(s) ?? 0;
  const profitable = signals
    .filter(isHeadlineProfitable)
    .sort((a, b) => honestTotal(b) - honestTotal(a));
  const executable = profitable.filter(isTwoLegExecutable);
  const closest = signals
    .filter(
      (s) =>
        isTwoLegExecutable(s) &&
        !s.flags.includes('price_distortion') &&
        s.netAfterCapitalUsdc != null &&
        !s.isProfitable,
    )
    .sort((a, b) => (b.netAfterCapitalUsdc ?? -Infinity) - (a.netAfterCapitalUsdc ?? -Infinity))[0] ?? null;
  // Σ is pool-aware: rows with an Olive leg on the same underlying draw on the SAME custody
  // collateral, so only each pool's best single clip adds to the total — summing them
  // double-counts shared capacity. A pair of two listed venues trades its own contract's
  // sizes (one signal per contract), so each adds in full (row 108).
  const bestPerPool = new Map<string, number>();
  for (const s of executable) {
    const t = honestTotal(s);
    const pool = s.buyVenue === 'olive' || s.sellVenue === 'olive' ? `olive:${s.underlying}` : s.pairKey;
    if (t > (bestPerPool.get(pool) ?? -Infinity)) bestPerPool.set(pool, t);
  }
  return {
    topExecutable: executable.slice(0, 3),
    topAny: profitable.slice(0, 3),
    executableProfitableCount: executable.length,
    lpOnlyProfitableCount: profitable.length - executable.length,
    opportunitiesCount: signals.filter((s) => s.isOpportunity).length,
    totalExecutableUsd: Math.round([...bestPerPool.values()].reduce((a, b) => a + b, 0) * 100) / 100,
    closest,
  };
}

/** A socket with more than this still queued hasn't read the previous frame. */
export const WS_MAX_BUFFERED_BYTES = 1 << 20;
/** Frames skipped in a row before a non-reading client is dropped. */
export const WS_STUCK_FRAMES = 20;

type WsSendTarget = Pick<WebSocket, 'bufferedAmount' | 'send' | 'terminate'>;

/**
 * ws queues every frame in this process for a client that stops reading, so
 * one stuck socket on the public /ws could grow the heap to its 256 MB cap.
 * Each cycle frame is a full snapshot for its underlying (no deltas), so
 * skipping frames for a lagging client loses nothing; one that stays behind
 * for WS_STUCK_FRAMES is terminated (its 'close' handler unregisters it).
 */
export function sendOrSkip(socket: WsSendTarget, state: { lagging: number }, msg: string): void {
  if (socket.bufferedAmount > WS_MAX_BUFFERED_BYTES) {
    if (++state.lagging >= WS_STUCK_FRAMES) socket.terminate();
    return;
  }
  state.lagging = 0;
  socket.send(msg);
}

export async function buildServer(deps: ApiDeps): Promise<FastifyInstance> {
  const { cfg, orchestrator, storage, olive } = deps;
  const app = Fastify({ logger: false });
  await app.register(cors, { origin: true });
  // One BTC overview is ~3 MB of JSON; gzip cuts it ~7×. Brotli is left out: on the VPS its stream took
  // 1.8–5.5 s per overview against gzip's ~1.2 s, for a body 3% smaller (2026-12-19). The WS frames are
  // the same JSON, and browsers negotiate permessage-deflate, so they are compressed too.
  await app.register(compress, { threshold: 1024, encodings: ['gzip', 'deflate'] });
  await app.register(websocket, { options: { perMessageDeflate: { threshold: 1024 } } });

  const overviewConfig = {
    ivSpreadThresholdVols: cfg.ivSpreadThresholdVols,
    pollIntervalMs: cfg.pollIntervalMs,
    underlyings: cfg.underlyings,
    fees: {
      deriveTakerFeeBps: cfg.deriveTakerFeeBps,
      oliveFee: `min(${cfg.oliveFeeNotionalBps} bps notional, ${cfg.oliveFeePremiumPct}% premium)`,
      solanaFeeUsdc: cfg.solanaFeeUsdc,
      capitalBorrowRateApr: cfg.capitalBorrowRateApr,
      capitalFreeDays: cfg.capitalFreeDays,
    },
  };

  const normalizeUnderlying = (u: unknown): string => {
    const s = typeof u === 'string' ? u.trim().toUpperCase() : '';
    return cfg.underlyings.includes(s) ? s : (cfg.underlyings[0] ?? '');
  };

  // Fields every cycle message carries regardless of subscription.
  const metaOf = (latest: NonNullable<Orchestrator['latest']>) => ({
    ts: latest.ts,
    durationMs: latest.durationMs,
    health: latest.health,
    spots: latest.spots,
    realtime: latest.realtime,
    oliveCaveats: latest.oliveCaveats,
    config: latest.config,
  });

  app.get('/api/overview', async (req) => {
    const q = req.query as { underlying?: string };
    const latest = orchestrator.latest;
    if (!latest) {
      return {
        ts: null,
        rows: [],
        signals: [],
        health: null,
        spots: {},
        realtime: null,
        oliveCaveats: [],
        config: { ivSpreadThresholdVols: cfg.ivSpreadThresholdVols, pollIntervalMs: cfg.pollIntervalMs, underlyings: cfg.underlyings, fees: {} },
        underlying: null,
        kpi: buildKpis([]),
      };
    }
    // No param → full snapshot (scripts/compat); ?underlying=X → filtered.
    const filtered = q.underlying !== undefined;
    // An empty name (the dashboard's first load) opens on the underlying of the best clip.
    const underlying = filtered ? normalizeUnderlying(q.underlying || kpiOf(latest).topExecutable[0]?.underlying) : null;
    return {
      ...metaOf(latest),
      rows: filtered ? latest.rows.filter((r) => r.underlying === underlying) : latest.rows,
      signals: filtered ? latest.signals.filter((s) => s.underlying === underlying) : latest.signals,
      underlying,
      kpi: kpiOf(latest),
    };
  });

  app.get('/api/opportunities', async () => {
    const latest = orchestrator.latest;
    const signals = (latest?.signals ?? []).filter((s) => s.isOpportunity);
    return { ts: latest?.ts ?? null, signals, config: latest?.config ?? null };
  });

  // Current maker-quote hits (alerts.ts) with their multiple over the best clean route;
  // ?all=1 also lists the ones MAKER_ALERT_MIN_CLEAN_MULTIPLE keeps out of alerts.
  app.get('/api/maker-hits', async (req) => {
    const q = req.query as { all?: string };
    const latest = orchestrator.latest;
    const laneCfg = q.all === '1' ? { ...cfg, makerAlertMinCleanMultiple: 0 } : cfg;
    const hits = latest ? findMakerQuoteHits(latest.signals, orchestrator.fullRows, laneCfg, latest.ts) : [];
    return { ts: latest?.ts ?? null, minCleanMultiple: cfg.makerAlertMinCleanMultiple, minTheoMultiple: cfg.makerAlertMinTheoMultiple, hits };
  });

  app.get('/api/surface', async (req, reply) => {
    const q = req.query as { underlying?: string; expiry?: string };
    // Each distinct underlying is an upstream Derive call on the shared
    // rate budget (and a feed-cache entry) — only configured ones are served.
    const underlying = (q.underlying ?? cfg.underlyings[0] ?? 'SOL').trim().toUpperCase();
    if (!cfg.underlyings.includes(underlying)) {
      return reply.code(400).send({ error: `unknown underlying; expected one of ${cfg.underlyings.join(',')}` });
    }
    return orchestrator.getSurface(underlying, q.expiry);
  });

  app.get('/api/lasting', async () => orchestrator.lasting.snapshot(Date.now()));

  app.get('/api/pair', async (req) => {
    const q = req.query as { pairKey?: string };
    if (!q.pairKey) return { row: null, signal: null };
    const row = orchestrator.fullRows.get(q.pairKey) ?? null;
    const signal = (orchestrator.latest?.signals ?? []).find((s) => s.pairKey === q.pairKey) ?? null;
    return { row, signal, ts: orchestrator.latest?.ts ?? null, usdtUsd: orchestrator.latest?.config.usdtUsd ?? null };
  });

  app.get('/api/history', async (req) => {
    const q = req.query as { pairKey?: string; hours?: string };
    if (!q.pairKey) return { error: 'pairKey required' };
    const hours = Math.min(720, Math.max(1, Number(q.hours) || 24));
    const points = storage.getSpreadHistory(q.pairKey, Date.now() - hours * 3_600_000);
    return { pairKey: q.pairKey, hours, points };
  });

  // Callput requests/fills with the feed's leg quotes at request time (recorder, row 88).
  app.get('/api/callput-fills', async (req) => {
    const limit = Math.min(500, Math.max(1, Number((req.query as { limit?: string }).limit) || 100));
    const rec = deps.callputFills;
    return rec
      ? { enabled: true, lastError: rec.lastError, summary: summarizeCallputFills(rec.latest(500)), records: rec.latest(limit) }
      : { enabled: false, lastError: null, summary: null, records: [] };
  });

  // Every Olive market's free capacity and hedge venues (watcher sweep, ~10 min old at most).
  // ?all=1 lists every crossing (expiry, venue pair); default only those passing the notice thresholds.
  app.get('/api/listing-watch', async (req) => {
    const snap = deps.listingWatch?.snapshot();
    if (!snap) return { disabled: true };
    const all = (req.query as { all?: string }).all === '1';
    const t = { minStrikes: cfg.volGapMinStrikes, minVolGap: cfg.volGapMinVols, minCrossPct: cfg.volGapMinCrossPct };
    return { ...snap, thresholds: t, gaps: all ? snap.gaps : snap.gaps.filter((g) => passesVolGap(g, t)) };
  });
  app.get('/api/contract-watch', async () => deps.contractWatch?.snapshot() ?? { venue: null, values: {}, lastPollAt: null, lastError: 'disabled' });

  app.get('/api/olive-pools', async () => ({ pools: deps.olivePools?.latest() ?? [], thresholdUsd: cfg.olivePoolAlertUsd }));

  // Read-only relay for the dashboard's position monitor (row 120): Derive answers its public account methods
  // with CORS for derive.xyz only, so the browser asks through here. The wallet or subaccount id arrives in the
  // body of each request and is neither stored nor logged (the server runs with logger: false).
  app.post('/api/derive-account', async (req, reply) => {
    const b = (req.body ?? {}) as { wallet?: unknown; subaccountId?: unknown };
    const [method, params] =
      typeof b.wallet === 'string' && /^0x[0-9a-fA-F]{40}$/.test(b.wallet)
        ? ['get_subaccounts', { wallet: b.wallet }]
        : Number.isSafeInteger(b.subaccountId) && (b.subaccountId as number) > 0
          ? ['margin_watch', { subaccount_id: b.subaccountId }]
          : [null, null];
    if (!method) return reply.code(400).send({ error: 'wallet (0x… address) or subaccountId required' });
    try {
      const r = await fetch(`${cfg.deriveBaseUrl}/public/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(10_000),
      });
      const j = (await r.json()) as { result?: unknown; error?: { message?: string } };
      if (!r.ok || j.error) return reply.code(502).send({ error: `derive ${method}: ${j.error?.message ?? `HTTP ${r.status}`}` });
      return { result: j.result };
    } catch (e) {
      return reply.code(502).send({ error: `derive ${method}: ${e instanceof Error ? e.message : String(e)}` });
    }
  });

  // Lite rows for held contracts across underlyings (position monitor): ?c=ANT-20261231-135-P,… — every row of
  // each contract's underlying, date, strike and kind, so the browser picks the one carrying its leg's venue.
  app.get('/api/held-rows', async (req) => {
    const want = String((req.query as { c?: string }).c ?? '')
      .split(',')
      .map((s) => /^([A-Z0-9]+)-(\d{8})-(\d+(?:\.\d+)?)-([CP])$/.exec(s.trim()))
      .filter((m): m is RegExpExecArray => m != null)
      .slice(0, 50)
      .map((m) => ({ underlying: m[1], date: m[2], strike: Number(m[3]), kind: m[4] === 'C' ? 'call' : 'put' }));
    const rows = (orchestrator.latest?.rows ?? []).filter((r) =>
      want.some((w) => r.underlying === w.underlying && r.kind === w.kind && r.strike === w.strike && r.expiryDate.replace(/-/g, '') === w.date),
    );
    return { ts: orchestrator.latest?.ts ?? null, rows };
  });

  // Manual-RFQ helper (row 125): computed on request from the last cycle, never pushed or persisted.
  app.get('/api/rfq-candidates', async (req, reply) => {
    const q = req.query as { underlying?: string; size?: string };
    const underlying = q.underlying ? q.underlying.trim().toUpperCase() : null;
    if (underlying != null && !cfg.underlyings.includes(underlying)) {
      return reply.code(400).send({ error: `unknown underlying (configured: ${cfg.underlyings.join(', ')})` });
    }
    const size = q.size === undefined ? 10 : Number(q.size);
    if (!(Number.isFinite(size) && size > 0 && size <= 100_000)) return reply.code(400).send({ error: 'size must be a positive number of contracts' });
    return orchestrator.rfqCandidates(underlying, size);
  });

  // Flips on Derive (row 128), every underlying: the last cycle's result.
  app.get('/api/rfq-flips', async () => deps.flips?.latest() ?? { ts: null, flips: [], lastError: 'disabled' });

  app.get('/api/rfq-prints', async (req, reply) => {
    const q = req.query as { underlying?: string };
    const underlying = q.underlying ? q.underlying.trim().toUpperCase() : null;
    if (underlying != null && !cfg.underlyings.includes(underlying)) {
      return reply.code(400).send({ error: `unknown underlying (configured: ${cfg.underlyings.join(', ')})` });
    }
    const src = deps.rfqPrints;
    if (!src) return { prints: [], summary: [], lastPollAt: null, lastError: 'disabled' };
    const prints = src.list(underlying);
    return { prints: prints.slice(0, 200), summary: summarizeRfqPrints(prints), lastPollAt: src.lastPollAt, lastError: src.lastError };
  });

  app.get('/api/parity', async (req, reply) => {
    const q = req.query as { underlying?: string };
    const underlying = (q.underlying ?? '').trim().toUpperCase();
    if (q.underlying !== undefined && !cfg.underlyings.includes(underlying)) {
      return reply.code(400).send({ error: `unknown underlying (configured: ${cfg.underlyings.join(', ')})` });
    }
    const all = orchestrator.latest?.parity ?? [];
    return { ts: orchestrator.latest?.ts ?? null, parity: q.underlying !== undefined ? all.filter((p) => p.underlying === underlying) : all };
  });

  // The summary reads ~65k rows/day in pages, yielding between them (see summarizeStoredEpisodes) — ~9 s on the
  // VPS. Concurrent and repeated requests share one computation; once it is older than the cache window the
  // last result is still served at once while one background pass refreshes it, so only the first request
  // after boot waits and a polling dashboard never stacks passes.
  const episodeSummaryCache = new Map<number, { at: number; body: Promise<unknown>; refreshing: boolean }>();
  app.get('/api/episodes/summary', async (req) => {
    const q = req.query as { days?: string };
    const days = Math.min(90, Math.max(1, Number(q.days) || 7));
    const compute = (): Promise<unknown> => {
      const sinceTs = Date.now() - days * 86_400_000;
      const open = orchestrator.episodes.snapshotOpen();
      return summarizeStoredEpisodes(storage, sinceTs, open, cfg.pollIntervalMs * 1.5, undefined, undefined, flickerGapMs(cfg.pollIntervalMs)).then((rows) => ({
        days,
        sinceTs,
        pollIntervalMs: cfg.pollIntervalMs,
        trackingSinceTs: orchestrator.startedAt,
        openCount: open.length,
        rows,
      }));
    };
    const hit = episodeSummaryCache.get(days);
    if (!hit) {
      const entry = { at: Date.now(), body: compute(), refreshing: false };
      episodeSummaryCache.set(days, entry);
      entry.body.catch(() => {
        if (episodeSummaryCache.get(days) === entry) episodeSummaryCache.delete(days);
      });
      return entry.body;
    }
    if (Date.now() - hit.at >= EPISODE_SUMMARY_CACHE_MS && !hit.refreshing) {
      hit.refreshing = true;
      const next = compute();
      next.then(
        () => episodeSummaryCache.set(days, { at: Date.now(), body: next, refreshing: false }),
        () => {
          hit.refreshing = false;
        },
      );
    }
    return hit.body;
  });

  // Health never touches the database: the watchdog restarts the service when this takes 10 s, and a cold
  // COUNT(*) over the signals table alone took 5.4 s on the VPS (watchdog restarts, 2026-12-09).
  // Event-loop delay over the last full minute: how long a request could wait behind the cycle's work.
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  let loopWindow: { p50Ms: number; p99Ms: number; maxMs: number } | null = null;
  const loopTimer = setInterval(() => {
    loopWindow = {
      p50Ms: Math.round(loopDelay.percentile(50) / 1e6),
      p99Ms: Math.round(loopDelay.percentile(99) / 1e6),
      maxMs: Math.round(loopDelay.max / 1e6),
    };
    loopDelay.reset();
  }, 60_000);
  loopTimer.unref();
  app.addHook('onClose', async () => {
    clearInterval(loopTimer);
    loopDelay.disable();
  });

  app.get('/api/health', async () => {
    const latest = orchestrator.latest;
    const oliveRealtime = olive?.getRealtimeHealth() ?? latest?.realtime ?? null;
    const rollup = buildHealthRollup({
      health: latest?.health ?? null,
      realtime: oliveRealtime,
      oliveCaveats: latest?.oliveCaveats ?? [],
      pollIntervalMs: cfg.pollIntervalMs,
      now: Date.now(),
    });
    return {
      ...rollup,
      health: latest?.health ?? null,
      oliveDetail: null,
      oliveRealtime,
      config: overviewConfig,
      runtime: {
        eventLoopLastMinute: loopWindow,
        cycleStepsMs: orchestrator.lastCycleSteps,
        quietUnderlyings: orchestrator.quietUnderlyings(),
        heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1048576),
        rssMb: Math.round(process.memoryUsage.rss() / 1048576),
      },
    };
  });

  // ── WS: per-underlying subscription ─────────────────────────────────────
  // The full snapshot is ~2 MB per cycle; the dashboard only renders one
  // underlying at a time, so clients subscribe and receive that underlying's
  // rows/signals plus the global KPI digest (header/KPI strip/top clips).
  // Frames are also deflated (permessage-deflate, registered above).
  const clients = new Map<WebSocket, { underlying: string | null; lagging: number }>();

  // One KPI digest per cycle, not one per message (it walks every signal across underlyings).
  const kpiByCycle = new WeakMap<object, ReturnType<typeof buildKpis>>();
  const kpiOf = (latest: NonNullable<Orchestrator['latest']>) => {
    let k = kpiByCycle.get(latest);
    if (!k) {
      k = buildKpis(latest.signals);
      kpiByCycle.set(latest, k);
    }
    return k;
  };

  const cycleMessage = (latest: NonNullable<Orchestrator['latest']>, underlying: string): string =>
    JSON.stringify({
      type: 'cycle',
      ...metaOf(latest),
      kpi: kpiOf(latest),
      underlying,
      rows: latest.rows.filter((r) => r.underlying === underlying),
      signals: latest.signals.filter((s) => s.underlying === underlying),
    });

  const digestMessage = (latest: NonNullable<Orchestrator['latest']>): string =>
    JSON.stringify({
      type: 'cycle',
      ...metaOf(latest),
      kpi: kpiOf(latest),
      underlying: null,
      rows: [],
      signals: [],
    });

  app.get('/ws', { websocket: true }, (socket: WebSocket) => {
    const state = { underlying: null as string | null, lagging: 0 };
    clients.set(socket, state);
    const latest = orchestrator.latest;
    if (latest) sendOrSkip(socket, state, digestMessage(latest));
    socket.on('message', (data) => {
      const sub = clients.get(socket);
      if (!sub) return;
      try {
        const msg = JSON.parse(String(data)) as { type?: string; underlying?: string };
        if (msg?.type !== 'subscribe') return;
        const u = typeof msg.underlying === 'string' ? msg.underlying.trim().toUpperCase() : '';
        if (!cfg.underlyings.includes(u)) return; // ignore invalid; keep the previous subscription
        sub.underlying = u;
        const cur = orchestrator.latest;
        // a subscribe flood from a non-reading client is backpressured like the broadcast
        if (cur) sendOrSkip(socket, sub, cycleMessage(cur, u));
      } catch {
        // ignore malformed frames
      }
    });
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => clients.delete(socket));
  });

  orchestrator.on('cycle', (payload) => {
    const digest = digestMessage(payload);
    const byUnderlying = new Map<string, string>();
    for (const [socket, sub] of clients) {
      if (socket.readyState !== socket.OPEN) continue;
      if (!sub.underlying) {
        sendOrSkip(socket, sub, digest);
        continue;
      }
      let msg = byUnderlying.get(sub.underlying);
      if (msg == null) {
        msg = cycleMessage(payload, sub.underlying);
        byUnderlying.set(sub.underlying, msg);
      }
      sendOrSkip(socket, sub, msg);
    }
  });

  // Serve the built dashboard when present (npm run build -w web).
  const here = dirnameOf(import.meta.url);
  // src/api/server.ts in development, dist/index.mjs when bundled.
  const webDist = [resolve(here, '../../../web/dist'), resolve(here, '../../web/dist')].find((p) => existsSync(p)) ?? '';
  if (existsSync(webDist)) {
    // Vite content-hashes everything under assets/, so a browser may keep those for good; index.html
    // (which names the current hashes) is revalidated on every load.
    await app.register(fastifyStatic, {
      root: webDist,
      cacheControl: false,
      setHeaders: (res, path) => {
        res.setHeader('cache-control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url === '/ws') {
        reply.status(404).send({ error: 'not found' });
      } else {
        reply.sendFile('index.html');
      }
    });
  }

  return app;
}

function dirnameOf(url: string): string {
  return join(fileURLToPath(url), '..');
}
