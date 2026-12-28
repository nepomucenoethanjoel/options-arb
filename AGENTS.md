# AGENTS.md — how to work on this repo

Multi-venue options arbitrage monitor (Derive, Olive, Coincall, Hypercall,
Callput, Deribit, OKX, Gate, Paradex, Aevo; Bybit/Binance deferred — geo-blocked from the US host). Read this before
changing anything. The short version: **this app's value is that every
number it shows is verified against venue reality — never weaken that to
make a number look better.**

## What this app is

- `server/` — Node ≥22 (built-in `node:sqlite`). Polls both venues every
  ~15s, matches instruments, computes signals, serves API + WebSocket +
  the built dashboard. Single process, no database server.
- `web/` — React dashboard (vite). The server serves its built bundle from
  `web/dist` — there is no second web server.
- `shared/` — types + math shared by both (BS pricing, Olive conventions).
- `deploy/` — VPS deployment kit (systemd unit, bootstrap, runbook).

## Non-negotiable rules

1. **The verification stack is load-bearing.** 670 tests (incl. a golden
   replay of a recorded live Olive × Derive cycle), typechecks in three
   workspaces, and `server/src/scripts/handcheck.ts` /
   `handcheck-books.ts` (live field
   parity against real venue data). Do not skip, weaken, or "fix" tests to
   make a change pass. If a test fails, the code is wrong or the venue
   changed — find out which.
2. **Every new venue assumption gets a DATA_SOURCES.md matrix row** (status
   VERIFIED-LIVE / DOCS-CONFIRMED / DOCUMENTED-ASSUMPTION / UNVERIFIED +
   evidence) in the same commit that introduces the assumption.
   Keep `docs/VENUES.md` (per-venue reference) and `docs/FINDINGS.md` (findings,
   open items) in step when a venue fact or finding changes.
3. **Honesty over headline numbers.** Fixes that reduce displayed edge are
   correct fixes (see git history: phantom-row removal, fee corrections,
   marginal-fill pricing). Never remove a flag or a cost to make totals
   prettier.
4. **No secrets in the repo.** `server/.env` (gitignored) holds public
   market config only; keep it that way. Keys/tokens live on machines,
   not in git.
5. **Conventions:** match surrounding code style; comments state
   constraints, not narration; one logical change per commit.

## Commands

```bash
npm install                 # once, at repo root (workspaces)
npm test                    # shared + server test suites — must be green
npx tsc -b shared server web  # typecheck — must be clean
npm run build -w shared -w web  # build dists
npm run handcheck -w server   # LIVE check of an Olive pair vs real venue data (read-only)
npm run handcheck:books -w server  # LIVE check of a book-venue pair (PAIR_KEY=… optional)
npm run callput:fills -w server    # LIVE read of recent Callput requests/fills on Base (HOURS=… optional)
npm run callput:settlements -w server  # LIVE Callput settlement prices vs Deribit delivery (DAYS=… optional)
bash deploy/deploy.sh root@<vps>  # deploy: build locally + ship + restart
```

## Architecture pointers

- Pricing conventions (verified, do not alter without new evidence):
  Olive calls `F=S·e^(rL·T)`, `df=e^(−rL·T)`; puts `F=S·e^(−rS·T)`,
  `df=e^(+rS·T)`; rates = per-custody borrow curve at `locked/(owned − escrow)`
  utilization (whole bps, floored; quadratic above the kink since 2026-11-17 —
  shape is config `OLIVE_RATE_CURVE_SHAPE`, not in the file, row 79) **plus the fixed-rate premium** `β·U2d·t/(t+τ)` for the tenor, and an
  order pays the Simpson average over its own lock (options: window from the
  pre-trade price) — `shared/src/math/olive.ts`, DATA_SOURCES rows 4, 78; strike
  band ±1σ (`K_L=S·e^(−rS·T−σ√T)`, `K_U=S·e^(rL·T+σ√T)`) at those zero-size tenor rates.
- `shared/src/venueSpecs.ts` — `VENUE_SPECS`: per-venue quote kind, whether users
  can short there, trading cutoff, settlement asset/window. Every entry is a
  DATA_SOURCES row.
- `server/src/matching/engine.ts` — grid = union of anchor chains by pairKey;
  synthesizers (Olive AMM) fill legs on demand. `MatchRow.legs` is per venue.
- `server/src/signals/engine.ts` — evaluates every vol-consistent venue pair
  per contract, keeps the best (shortable sell venue → clean book → honest
  total) plus `alternatives`; a profitable `iv_inverted` maker cross that pays more takes the row (row 84). A `wrapper_basis` pair's net excludes the two legs' level gap
  (`indexGapUsdc`, row 106), and a pair of one USD-settled and one USDT-settled venue
  (`settlementQuote`, `VENUE_SPECS`; rate from `server/src/usdtRate.ts`) excludes the USDT gap the same way, never adding it (row 129). Per-venue fees in `signals/fees.ts`; Olive-only
  capacity caps + marginal-fill VWAP in `signals/olive.ts`.
- `shared/src/math/oliveSurface.ts` — Olive's demand surface (row 99): port of Olive's
  client math, pinned by 8 replayed chain fills (`oliveSurface.test.ts`). Quotes are priced
  at σ·(1 + markup standing there) (adapter, account read via `decodeDemandSurface`);
  `expectedFillVwap` adds the order's push. Change it only with new chain evidence.
- `server/src/adapters/{coincall,hypercall,callput,deribit,okx,gate,paradex,aevo}.ts` — extra listed venues
  (`getChain`), enabled by `VENUES`; quote-level `flags` (`indicative_quote`) keep unproven venues out of headline totals;
  `single_maker` is informational since row 108 (the owner fills RFQ makers at size). A
  `single_maker` pair paying a multiple of the best route without a maker also posts on the
  maker-quote alert lane (`alerts.ts` `findMakerQuoteHits`, `MAKER_ALERT_*`, row 82).
- Capital drag (`CAPITAL_BASIS=margin`, `shared/src/math/margin.ts`, row 108): long premium + the short's
  initial margin (Hypercall portfolio model; else Derive's standard margin), capped at full
  collateral; nothing on trades expiring within `CAPITAL_FREE_DAYS` (14, `capitalDragUsd`, row 127). The same file's `planHedgedShort` drives the drawer's position calculator
  (`web/src/components/PositionCalculator.tsx`): size, edge and liquidation level for selling on
  the pair's sell venue with the hedge on its buy venue, prefilled from the cycle's quotes; rows sized
  so liquidation sits 5σ / 4σ / 3σ away (`contractsForSigmas`, σ = IV·√T, touch odds 2·N(−σ)).
  With the owner's Hypercall account loaded (`web/src/hypercallAccount.ts`: public `/portfolio?wallet=`, read
  in the browser, address only in localStorage — row 109) a Hypercall short is stacked on the whole book
  (`shared/src/math/hypercallAccount.ts`), `AccountPanel` shows the account's liquidation per underlying, and the profit table's
  Fits column (`ProfitTable.tsx` `fitsByPair`) shows how much of each profitable Hypercall-sell row the account can still carry; its Capital $ column is `Signal.capitalUsdc` × the row's size, next to APY, and
  its Close risk column is `closingRiskUsdc` (`shared/src/signal.ts`, row 130; also in the alerts and the Lasting tab): the settlement-basis estimate,
  only for venues that take their closing price differently (`settlesApart`). It is a risk, never subtracted. Book flags read only the side each leg trades; `wide_book` and `price_distortion`
  are informational.
- Adding a venue: adapter with `getChain` + fixture test from a captured live
  response, a `VENUE_SPECS` entry, a fee model, a raw fetcher in
  `handcheck-books.ts`, and DATA_SOURCES rows — same commit.
- `server/src/scheduler.ts` — cycle orchestration + change-gated persistence;
  a venue slower than Derive's read, or whose read times out, uses its previous chain (≤ 2 polls old, quotes keep their own `ts`;
  `latestChains.ts`, row 122; a read answering with an error empties it); an underlying with no gap for a day (seeded from stored episodes at start) is read every 4th cycle and reuses its last result in between,
  stale flags re-checked (`quietLane.ts`, `QUIET_POLL_EVERY`, row 123), signals past `HISTORY_RETENTION_DAYS` are pruned 2 min after start and hourly in
  500-row slices with pauses (`historyPrune.ts`; one synchronous DELETE froze the VPS 2.5 min), and signals price in slices of 250 contracts with event-loop yields (`computeSignalsYielding`);
  wrapper markets (Olive SPYX for SPY …) quote the Olive leg at K·(token/ETF spot) and price it per
  hedge unit (`wrapperAmmQuote`, row 94);
  per-venue fee-adjusted prices on lite rows (`signals/bestVenue.ts`), surface
  flags (`signals/surfaceChecks.ts`), parity (`signals/parity.ts`).
- `server/src/contractWatch.ts` — Hypercall contract admin-change watcher (row 103): EIP-1967 slots, beacons, owners, timelock delay, Safe signers/threshold/nonce → `🛡 CONTRACTS` notice; snapshot in `DATA_DIR`, `/api/contract-watch`.
- `server/src/listingWatch.ts` — listing & vol-gap watcher (row 104): venue listing endpoints → `🆕 LISTINGS`; a tracked expiry newly shared by two venues → `📅 EXPIRY`; a sustained whole-expiry bid-over-ask cross in vol terms, counting only strikes positive after both venues' fees, each contract listed → `📐 VOL GAP` and the dashboard's Vol gaps tab; snapshot in `DATA_DIR`, `/api/listing-watch`. Informational.
- `server/src/lastingWatch.ts` — lasting-gap lane (row 110): headline-tier venue pairs joined across flicker; a run qualifies
  once it has lasted `LASTING_ALERT_MIN_MINUTES` at `LASTING_ALERT_MIN_USDC` (RFQ maker runs `LASTING_MAKER_ALERT_MIN_MINUTES`, 2; a run peaking at `LASTING_ALERT_INSTANT_USDC`, 250, on its second cycle), labelled by cause (`index_drift` →
  Olive → `single_maker` → `price_distortion` → book gap); `/api/lasting`, the Lasting tab. A qualified run posts (`⏳ LASTING GAP`) only while it
  pays `LASTING_ALERT_MIN_PER_1000` (2.5) on $1,000 of capital (`payPerThousand`) and is worth `LASTING_ALERT_MIN_NOW_USDC` (10) that cycle; runs paying that are
  listed below the total threshold too. One notice per event (`eventKey`) per `LASTING_REALERT_MINUTES`, sooner only at twice the best pay sent. A notice lists the event's 3 best contracts with
  the return on the capital each clip ties up (`Signal.capitalUsdc`, the drag's base; opportunity alerts show it with the APY, `capitalNote`). A route alerted within
  `LASTING_REALERT_MINUTES` (60) is held back the same way, and every run is listed and counted (`recurrence`, runs in 24 h);
  runs and the route and event history are saved to `DATA_DIR/lasting.json` (at most once a minute, and on shutdown). `index_drift` (engine, informational):
  a leg's venue index >0.5% off the median of 3+ venues — Coincall left out, its index is the expiry's forward.
  Both this lane and the episode tracker also read each contract's `moreRoutes` (row 111): every other route netting > 0
  beyond the payload's alternatives, server-only — the scheduler strips it before the payload and the database.
- Cash ranking: `fitToCash` / `signalCashFit` (`shared/src/signal.ts`) scale an honest clip to the owner's cash (capital per contract, fixed order
  fees kept whole); `web/src/cash.ts` holds the amount in localStorage only — no request may carry it — and `CashFit.tsx` draws it in the Profit,
  Lasting, Derive-flip and top-clip views. The KPI, alerts and stored data keep full sizes.
- Positions tab (row 120): `shared/src/positions.ts` pairs the owner's Hypercall and Derive legs by contract (locked edge, close-now at
  `sellEff`/`buyEff`, alerts), `web/src/deriveAccount.ts` reads Derive's public `margin_watch` through the server's
  `POST /api/derive-account` relay (Derive's CORS admits derive.xyz only; wallet in the body, never stored or logged),
  `/api/held-rows` serves the held contracts' lite rows. Alerts are browser notifications while the page is open — nothing server-side.
- RFQ tab (rows 124-126, 128): `server/src/rfqCandidates.ts` pairs a leg to RFQ on an `RFQ_SPECS` venue (`shared/src/venueSpecs.ts`:
  minimum, RFQ taker fee, access) with a leg on another venue's screen (`effectivePrices`), priced as if the maker filled at the RFQ
  venue's mark, capital drag as the engine; `/api/rfq-candidates` computes on request from the last cycle (cached per cycle).
  `server/src/rfqPrints.ts` reads public RFQ fills once a minute (Derive `get_trade_history` taker rows with an `rfq_id`, mark at the
  fill; OKX `rfq/public-trades` blocks) into memory, 24 h, ≤ 2000 → `/api/rfq-prints`, the tab's "Fills vs mark". Derive rows carry
  wallets: the parser copies named price fields only. The app never sends an RFQ; nothing here reaches a total, episode or lasting run.
  `server/src/rfqFlips.ts` (row 128) lists Derive book orders far off the mark whose other side could be done by RFQ on Derive, at a price
  estimated from that contract's own single-leg RFQ fills; it runs on the orchestrator's `cycle` event, off the cycle's stack →
  `/api/rfq-flips`, `FlipsSection.tsx`, and one `🔁 DERIVE FLIP` notice (`FLIP_ALERT_MIN_USDC`, 50) — the only alert of this tab.
  Alerted only when `weak` is empty: 2+ fills, no other venue's mark against it, neighbouring strikes not past their marks too, and the minimum
  reached on the size makers filled. Do not loosen these without a real quote: an alerted $49.31 estimate was quoted $21.00 (2026-12-26).
- `server/src/priceAlerts.ts` — `PRICE_ALERTS` level notices on each cycle's spot (owner's position levels); informational, through `Alerter.notify`.
- `server/src/olivePools.ts` — sweeps every Olive market for free pool capacity → `/api/olive-pools`, alerts when a hedgeable untracked pool is funded.
- `server/src/callputRecorder.ts` — records every Callput request/fill on Base with the feed's leg quotes at request time → `DATA_DIR/callput-fills.jsonl`, `/api/callput-fills` (row 88). Informational, like the pool watcher.
- `server/src/episodes.ts` — gap episodes at cycle resolution (headline /
  reference / quote_only / parity) → `/api/episodes/summary`; never pruned, so the
  table is far larger than the heap (~65k rows/day): summaries read it in pages
  (`readEpisodeBatch` + `summarizeStoredEpisodes`, yielding to the event loop between
  pages) — never `getEpisodes` + an array (that OOM'd the server on 2026-11-11), and never
  one long synchronous pass (7.5 s freeze on the VPS). `test/episodes-stream.test.ts`
  pins both: a capped-heap run and the page/yield behaviour.
  `count` is raw and flickery (a gap crossing the threshold is stored as many episodes), so
  the summary also reports `oneCycleCount`, flicker-merged `mergedCount` and `sustainedCount`
  (10+ min, $5+): quote the merged/sustained figures, not the raw count, as "how many gaps".
- Reference-only venues (`REFERENCE_VENUES`, default none) carry `reference_venue` (headline-blocking);
  informational flags (`smile_outlier`, `calendar_inversion`, parity rows) never
  reach the KPI. The KPI may use the fill model's best smaller Olive clip
  (`honestTotalNetUsdc`), never above the quoted full-clip total.
- `test/golden.test.ts` — replays a recorded live Olive × Derive cycle; any
  change to those numbers fails it (re-record only with evidence).
- `server/src/api/server.ts` — REST + WS + `buildKpis` (pool-aware Σ takes
  `min(quoted, expected)` per clip — the honest headline; one best clip per Olive pool, every
  book-to-book contract in full).
- Olive's market file (`marketFile.ts`) is the primary live data source;
  `.env` pins are fallbacks only.

## Deploy notes

The VPS never compiles: `deploy.sh` ships prebuilt dists and the box runs
`npm ci --omit=dev`. Keep that invariant or update the kit deliberately.
The dashboard is unauthenticated — firewall guidance is in `deploy/README.md`.
