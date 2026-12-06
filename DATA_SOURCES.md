# DATA_SOURCES.md — Venue data provenance

Everything in this file was verified against live endpoints on **2026-09-27**.
Update this file whenever a discovery step is re-run (`npm run probe:olive`) or
an endpoint changes behavior.

---

## 1. Derive.xyz (EVM / OP-Stack) — documented + live-verified

Docs: `https://docs.derive.xyz` (API v3). Machine-readable specs:
`https://docs.derive.xyz/openapi.json`, `websocket.asyncapi.json`.

| Item | Value |
|---|---|
| HTTP base (mainnet) | `https://api.derive.xyz/v3` |
| HTTP base (testnet) | `https://testnet.api.derive.xyz/v3` |
| WS (mainnet) | `wss://api.derive.xyz/v3/ws` |
| Legacy host (v2, still live) | `https://api.lyra.finance` / `wss://api.lyra.finance/ws` |
| Auth | none for `public/*` |

### Calling convention (IMPORTANT)

- **HTTP**: `POST https://api.derive.xyz/v3/<method>` with the **flat params
  object as the JSON body**. A `{"jsonrpc","id","method","params"}` envelope is
  silently mis-parsed on HTTP — envelope form is **WebSocket only**.
- Example: `POST /v3/public/get_time` → `{"id":"<uuid>","result":1790533334393}`

### Endpoints used by this app

| Method | Notes |
|---|---|
| `public/get_all_instruments` | Params: `instrument_type:'option'`, `expired:false`, `currency`, `page`, `page_size` (max 1000). Returns `{instruments, pagination}`. `public/get_instruments` (plural) does **not** exist on v3 — only on the legacy host. |
| `public/get_tickers` | Params: `instrument_type:'option'`, `currency`, `expiry_date` (int `YYYYMMDD`). Returns `{tickers: {<name>: <ticker>}}`. **Abbreviated keys** — see below. |
| `public/get_latest_signed_feeds` | Params: `currency`, `expiry` (optional). Returns `spot_data`, `fwd_data`, `vol_data` (SVI), `rate_data`. |
| `public/get_option_settlement_prices` | Broken on v3 (`-32603`); works on legacy host. Only needed for expired-option reconciliation — not used at runtime. |

### Ticker response shape (abbreviated / "slim" keys)

Per instrument: `t` (ts ms), `b`/`B` (best bid px/size), `a`/`A` (best ask
px/size), `M` (mark), `I` (index), `stats` (`oi`, volume, …), and
`option_pricing`: `d` delta, `g` gamma, `v` vega, `t` theta, `r` rho,
**`i` implied vol** (fraction, e.g. `0.55`), `bi`/`ai` bid/ask IV, `f` forward,
`m` mark, `df` discount factor.

### SVI surface

`vol_data` entries: `currency`, `expiry` (ts sec), `timestamp`, `deadline`,
`confidence`, `SVI_a`, `SVI_b`, `SVI_m`, `SVI_rho`, `SVI_sigma`, `SVI_fwd`,
`SVI_refTau`, plus oracle `signatures`/`signers`.
Total variance `w(k) = a + b·(ρ(k−m) + √((k−m)² + σ²))`, `k = ln(K/F)`,
`IV = √(w / refTau)`.

**Accuracy vs per-strike quoted IVs (measured 2026-09-28, 187 live SOL
options): near-money agreement is ~1 vol pt, but the full chain deviates —
RMS by expiry 2.8–17.9 vol pts, worst on near-dated deep wings** (e.g.
20261002: RMS 17.98, max 61 pts at K=60 vs spot 118). The per-strike
`option_pricing.i` values are mark/tick-derived and jump on the wings; SVI
is the smoothed curve. Use: chart overlay ONLY — signals use per-instrument
quoted IVs. Also note Derive's own deep-wing mark/IV inconsistency: e.g.
SOL-20261225-500-P mark vs BS-at-their-IV differs $1.98 on a $377 mark
(the app flags this via `iv_mark_inconsistent`).

### WebSocket

`ticker.<name>.<interval>` is **deprecated and rejected**; use
`ticker_slim.<instrument_name>.<100|1000>`. Subscribe:
`{"id":1,"method":"subscribe","params":{"channels":[...]}}`.
This app uses REST polling in v1 (rate-limit headroom is fine); WS is a future
optimization.

### Rate limits (docs.derive.xyz/rate-limits.md)

Public: **5 TPS / 25 requests per 5 s window per IP**; max 4 concurrent WS
clients per IP. The adapter enforces a global token bucket.

### Observed quirks (as of 2026-09-27)

- v3 REST tickers returned **zeroed books/stats** (b/B/a/A/stats = 0) for ETH
  options while the **legacy host showed real quotes/OI** for the same
  instruments (marks identical). → `DERIVE_BOOK_SOURCE=merge` default.
- Quote currency is **USDC**. Options settle 08:00 UTC; Derive settlement uses
  a 30-min TWAP of the underlying (per Derive docs) — differs from Olive's
  Stork oracle print (see caveats in the UI).

### Instrument naming

`{CURRENCY}-{YYYYMMDD}-{STRIKE}-{C|P}` e.g. `ETH-20261030-2900-C`;
fractional strikes use `_` decimals (`2400_5` = 2400.5).
Currencies verified via `public/get_all_currencies`: include **BTC, ETH, SOL,
ZEC** (overlap with Olive), plus many more.

---

## 2. Olive Exchange (Solana) — discovered (no public API docs)

Docs `https://docs.olive.exchange` describe protocol mechanics only — **no
REST/GraphQL spec, no program IDs, no SDK**. The following was recovered from
the production frontend's embedded deployment manifest
(`olive.exchange/_next/static/chunks/6394-*.js`).

### 2a. Backend REST API (primary path)

| Item | Value |
|---|---|
| Base | `https://olive.exchange/api/v1` |
| Auth gate | Requires headers `X-API-Key` (**any non-empty value** accepted) and `X-Request-ID` (uuid). Without them: `400 {"message":"Missing required security headers"}`. |

Verified live routes:

- `GET /health` → `{status:"healthy", runtimeRole:"api", version, buildSha}`
- `GET /status` → runtime status incl. `activeFlags` (e.g.
  `realtimeIndexing`, `websocketRedisAdapter`, `executionOracleProvider:
  "stork-fast"`) and indexer metrics
- `GET /pools` → `{success:true, data:[…]}` — **was empty at first probe**
  (indexer had 0 signatures scanned after a fresh deploy
  `olive-mainnet-elfk-20260919`, uptime ~85 min). Route exists; data expected
  once indexing populates.
- `GET /pools/<PDA>` → `{"message":"Pool not found"}` (same reason)
- Unknown routes → helpful 404 echoing the path. No `/openapi`, `/swagger.json`,
  `/docs`.

**Status: RE-PROBE REGULARLY** — run `npm run probe:olive` and append findings
below. Market-data routes (chains/quotes) are expected under this router.

### 2b. WebSocket

Socket.io v4 gateway at `https://olive.exchange/socket.io/` (handshake verified,
no header gate). Event names not yet captured — requires a live browser session.
Not used in v1.

### 2c. On-chain (fallback path — fully permissionless)

| Item | Value |
|---|---|
| Program ID | `ELfKgKXLdcnLaq3oHzJJHRCKUat9q2tJsxvr3NMbELbB` (mainnet) |
| Program data | `4f8hcDtxfxwGByDSGSCdgJ4PeXMCr2x6jS4bureQ61EV` |
| IDL | Anchor IDL account PDA (`DJuyEixrCzA4pYc1aXgtEQTvijNhHtv2om6zL6MRZgWw`) **verified absent** — no published IDL |

Pool accounts (owner = program, verified live):

| Underlying | Pool PDA |
|---|---|
| SOL | `8K1JCw3bb1WKh6wcw8ehZW8UUPJti6quqNuDa7gMQRFZ` |
| BTC | `Cu5SM3wBGbzgEcYt4PqiQPC8NgsowL6eegWx7KaV91wH` |
| ETH | `6NsPFDcRzih2CuJyDTLmD3DcLgxrMt2sCJQJGmWzb4yJ` |
| PAXG | `DiTdbnG5wQxVdw38zXt46Kf6hbqQ3dFHtENy51e67nkN` |
| JUP | `5UoG1xiy8Kh1PqncYm9qfTmGLVaFK9c8oGdEmXN1zsTD` |
| NVDAX | `C5pLamu5reyo3fAeycTEPBXaorGK8TaESYzYhQPGSkeL` |
| ZEC | `2EKB39dNctokhTeE7XLLeJcTCWhs71qZ4FKXufSpEiJL` |

Underlying-custody volatility-oracle accounts (deployment manifest, 2026-09-19
redeploy; each pool also has a stable-custody oracle not listed):

| Underlying | Vol-oracle PDA |
|---|---|
| SOL | `94Qdd6omWrybikFNvuREMTxFLaGL8L6MLzDukQJbBYjg` |
| BTC | `7S4AU2vvBTSfXmaHdky1FpepPJttPp8FLZtPbsoLXkBG` |
| ETH | `43ydXzwdaWmiAAPWAbQA2iAKjpPxqFXkw34Yxsw8YWZD` |
| PAXG | `GrepgKevNmJqCvW2qPqHDqjsP92NCQakVsjA7nSTUm98` |
| JUP | `GCuGWHCP2KeAgpdbc5sGPECPDLQ3RjEZF1xpwZxVEVwW` |
| NVDAX | `7y1E7tDYJNrEPrsrLvnatppJsYDQLM4cKMDs8GrnDJBd` |
| ZEC | `CXr4JBnZdMLqSkqycRMPMo6Pu2CDvLuem6PHETp3w6J6` |

**Vol-oracle account layout (145 bytes, reverse-engineered from live accounts):**

```
0x00  8    Anchor discriminator
0x08  32   pubkey (price account)
0x28  32   pubkey (authority)
0x48  32   opaque/hash-like state
0x68  u64  tau window, seconds        (observed 1,296,000 = 15 days — matches docs)
0x70  u64  min refresh interval, s    (observed 900 — matches docs)
0x78  u64  last update, unix seconds
0x80  u64  last oracle price × 1e6    (BTC 81362.57 / ETH 2614.39 / USDC 0.999825 observed)
0x88  u64  variance floor/seed × 1e8  (observed 100,000 → 0.001)
0x90  u8   flags (0xff)
```

**Operational finding (2026-09-27): the volatility keeper is inactive since
the 2026-09-19 redeploy.** `/health` reports `keeperAutoStart: false` and all
vol-oracle timestamps are 11–209 h old (SOL's underlying oracle is closed
entirely; two independent RPCs agree). The variance word is therefore a seed
value, not live vol. Consequences encoded in the app:

- Model vol is treated as **unavailable** unless the oracle is fresh OR an
  explicit `OLIVE_VOL_OVERRIDES` env entry pins it; the UI shows
  `model_vol_unavailable_keeper_inactive` and signals are suppressed honestly.
- The oracle's `lastPrice × 1e6` (with staleness flag) and Derive's index
  price serve as spot fallbacks for AMM synthesis.
- When Olive restarts their keeper, `npm run probe:olive` should be re-run and
  the live-variance word re-verified (offset 0x88 is the candidate).

### 2d. Protocol semantics (affect signal interpretation)

- **AMM, not an order book**: options are minted/sold by the liquidity pool.
  Any strike within live bounds can be quoted at any expiry 1–365 d, so the
  Derive chain drives the comparison grid.
- **Pricing** (convention **verified against their live production UI at 7d
  (2026-09-27) AND 269d (2026-09-28) tenors** — see §3): Black-Scholes with
  per-kind rate treatment —
  `call: F = S·e^(r_long·T), df = e^(−r_long·T)` (classic BS at the long
  rate) and `put: F = S·e^(−r_USDC·T), df = e^(+r_USDC·T)` (strike accretes
  at the short rate) — expiry at **08:00 UTC** (TV symbol timestamps
  1791100800000 / 1813910400000). At 7d the discount factors are ≈1 (the
  original "df ≈ 1" reading); at 269d they are decisive (SOL call: df=1
  overstates by $3.81 = 11.8%; put: understates by $0.41). Rates are
  per-custody admin-set values surfaced in their UI as "Fixed Rate (L/S)"
  (SOL: 15.04% / 2.00% as of 2026-09-28). Their UI displays vega per 1% vol
  and theta/day including the carry term. NOTE: their displayed PUT delta
  uses classic d1 at +r_USDC — inconsistent with their own price form (which
  the 269d put fits to $0.008); trust the price, not their put delta.
- **Model vol**: per-asset EWMA realized vol. Their frontend shows it live
  (SOL ≈ 69% on 2026-09-27) via socket.io streaming; the on-chain vol-oracle
  word is only maintained by the (currently inactive) keeper.
- **Strike bounds**: ±1σ bands around oracle spot:
  `K_L = S·e^(−r_USDC·T − σ√T)`, `K_U = S·e^(r_token·T + σ√T)` (docs use n=m=1).
- **Fully collateralized** (calls backed by underlying, puts by USDC); keeper
  auto-exercises ITM at expiry; effectively European (manual ITM exercise
  allowed pre-expiry).
- **Fees**: `min(5 bps of notional, 10% of premium)` since 2026-10-21 (2.5 bps before; matrix row 77), split 25/75 company/pool.
- **Settlement price**: Stork oracle (`stork-fast`), with Pyth symbols as
  fallback — vs Derive's 30-min TWAP. Encoded as a signal caveat.
- **Directionality caveat**: users buy options from the pool and sell them
  back; writing fresh options to the pool is an LP role. "Sell vol on Olive"
  signals are flagged `direction_limited`.

### 2d-ter. THE live data source: the market-state file (2026-09-27)

Found by hooking the frontend's own `fetch` calls. Everything the UI displays
flows from here:

```
GET https://olive.exchange/public/market/{SYM}%2FUSDC.json
```

Plain CDN file, **no auth**, regenerated every ~5 s by their reader-2 service.
Contents (top-level keys): `asOf`, `ticker` (all 7 Stork prices + USDC),
`market` (24h volume/OI activity), `trades`, `state` (the live pool snapshot),
`utilization`, `marketEnvelope`. The important paths:

- `state.payload.snapshot.volatility.volatility` — **live model vol**. Their
  backend PROJECTS the EWMA forward (`projectionBranch: "blended_update"`)
  from the last on-chain write using live prices — which is why the UI vol
  ticks while the on-chain word sits stale. Also carries `volatilityScaled`
  (×1e6), `tau`, `minUpdateIntervalSeconds: 900`.
- `state.payload.snapshot.poolSummary` — `aumUsd`, `openPositionEntryClaimsUsd`
  (→ available-liquidity proxy), utilization, LP pricing; `rawOnChainPoolSnapshot`
  has the E6-scaled equivalents + fixed-rate-wheel state.
- `state.payload.snapshot.executionOracle` — Stork price freshness/health.
- `state.payload.snapshot.rawOnChainPoolSnapshot.{underlyingCustody,usdcCustody}` —
  **per-custody free collateral** (decoded 2026-09-28): each custody carries
  `tokenOwned`, `tokenLocked` (raw integers) and `decimals` (underlying 9, USDC 6);
  `free = (owned − locked) / 10^decimals`. Calls lock the underlying custody
  (1 underlying each), puts the USDC custody (K USDC each) — these are the real
  per-kind capacity limits, and their UI's "Available Liquidity" card is exactly
  `freeUnderlying × spot + freeUSDC` (verified live: 23.7 SOL × $118.5 + $1,296 ≈
  $4,105). Wired into signal sizing 2026-09-28 (`poolCustodyByAsset`; the scalar
  AUM pin remains a fallback, flagged `pool_capacity_estimated`).
- `…Custody.borrowRateCurve` — **live pricing rates** (decoded 2026-09-28): each
  custody carries a utilization→bps curve (underlying: 0%→800, 80%→3500, 100%→16000
  bps; USDC: 0%→200, 80%→1500, 100%→8000). Their UI's "Fixed Rate (L/S)" and their
  pricer use the curve at current utilization (`tokenLocked / tokenOwned`):
  verified SOL 20.8% util → 15.02% vs UI 15.04%; USDC 0% util → 2.00% exact;
  BTC's USDC custody at 88.4% util → **42.15% short rate** (the 2026-09-27 2% pin
  was utilization-0); ZEC 84.6% → 30.06% (was pinned 27.18%). Wired 2026-09-28 —
  market-file rates override the `.env` pins (caveat `rates_live`), pins are
  fallback-only.

Live pool AUM observed 2026-09-27 ~21:30 UTC: SOL $4,921 · BTC $1,107 ·
ETH $1,510 — the BTC/ETH pools cannot collateralize a single new option at
those sizes.

### 2d-quat. socket.io realtime — INTEGRATED (2026-09-28)

Fully decoded and wired into the server (`adapters/olive/realtime.ts`):

- **Connect** `wss://olive.exchange/socket.io/?EIO=4&transport=websocket`,
  on engine `0{...}` open send `40{"realtimeVersion":2}` — a plain `40`
  gets `realtime_upgrade_required {requiredVersion:2}` and the server drops
  the connection.
- On `40{...sid}` namespace-connect, emit `42["subscribe_ticker",{}]` —
  **an empty payload is accepted; no wallet/auth needed**. (`subscribe_options`
  IS user-scoped: returns `subscription_error {error:"user must be a valid
  Solana address"}`.)
- Server then pushes `42["tickerPriceSnapshot",[…]]` **~1/s** with all Stork
  feeds: `[{symbol:"SOL/USD", price:118.52, publishTime:1790579647.42,
  fetchedAt:"2026-09-28T07:14:07.539Z"}, …]` (SOL, BTC, ETH, PAXG, JUP, ZEC,
  NVDAX).
- Engine keepalive: server `2` ping → reply `3` (pingInterval 25 s).
- The `connected` ack lists supported events: subscribe_ticker,
  subscribe_ticker_fast, subscribe_chat, subscribe_positions, subscribe_options,
  subscribe_tpsl, set_activity_scopes, realtime_frontier_repair_started,
  unsubscribe, ping. `subscribe_ticker_fast` pushed nothing in a 10 s probe.

App usage: one passive connection (like a browser tab), spot priority becomes
socket (~1 s) → market file (~5 s) → Pyth → on-chain oracle; caveat
`spot_realtime_socket`. A ≥1 % spot move vs the last cycle's print triggers an
early re-price (30 s cooldown). Config: `OLIVE_REALTIME`,
`OLIVE_REALTIME_SPOT_TRIGGER_PCT`, `OLIVE_REALTIME_MAX_SPOT_AGE_MS`,
`OLIVE_REALTIME_URL`. Status: `/api/health` → `oliveRealtime`, header badge
"Olive RT".

> **RETIRED upstream (observed 2026-11-11; stream silent on the box since
> 2026-10-27).** The gateway no longer advertises `subscribe_ticker` or
> `subscribe_ticker_fast`; its `connected` ack lists only subscribe_chat,
> subscribe_positions, subscribe_options (wallet-scoped), subscribe_tpsl,
> set_activity_scopes, realtime_frontier_repair_started, unsubscribe, ping.
> Sending `subscribe_ticker` is accepted silently and no `tickerPriceSnapshot`
> ever follows (40 s probe from a home IP and the VPS). Spot already falls back to
> the market file (§2d, matrix row 52), so no number changed; set
> `OLIVE_REALTIME=0`. See matrix row 76.

### 2d-bis. Other live endpoints discovered from their frontend (2026-09-27)

- `GET /api/v1/oracle/stork-fast-pair?poolName=<SYM>%2FUSDC` — **works for
  all pools** (verified SOL/BTC/ETH): signed Stork price packet
  (`data.member.value.payloadHex`, proof + expiry). Price is decodable from
  the payload; supersedes the dead public Pyth path for spot.
- `GET /api/v1/deployment/identity` — deployment manifest.
- Their frontend also streams vol/quotes/greeks over socket.io and reads
  chain state directly via Helius RPC with an embedded API key (not reused
  here). `/options/*` REST routes are a `:user` wildcard — not market data.

### 2e-bis. Per-pool snapshots (historical; superseded by the live market file §2d-ter)

Read from their pool menu 2026-09-27 ~20:50 UTC — kept for reference; the
market file now streams these values live:

| Pool | Oracle price | Fixed Rate (L/S) | Model vol |
|---|---|---|---|
| SOL | $122.78 | 15.07% / 2.00% | 68.98% |
| BTC | $84,571.62 | 8.00% / 2.00% | 49.10% |
| ETH | $2,687.62 | 8.00% / 2.00% | 53.35% |
| PAXG | $4,275.06 | 8.00% / 2.00% | 40.15% |
| JUP | $0.3441 | 8.00% / 2.00% | 146.14% |
| NVDAX | $225.78 | 8.00% / 2.00% | 55.84% |
| ZEC | $1,601.93 | 8.00% / 27.18% | 98.82% |

**Cross-venue coverage (2026-09-28):** of Olive's 7 pools, only SOL/BTC/ETH
and **ZEC** have a Derive options chain. Derive lists 7 ZEC expiries
(20261002…20270326, ~69 strikes $200-$8500; `public/get_all_instruments`
currency=ZEC). PAXG/JUP/NVDAX are Olive-only — no arb comparison possible.
ZEC wired into the scanner 2026-09-28 (rates 8%/27.18% — the odd 27% short
rate is their UI reading; pool AUM ~$1.1k cannot fund a single call, so all
ZEC rows are size-0 `pool_capacity_capped`). Note Derive ZEC IVs run
~120-150% vs Olive's ~101% — the one asset where the RICH side is Derive,
i.e. the executable direction (`buy_olive_sell_derive`).

These are the values wired via `OLIVE_VOL_OVERRIDES` / `OLIVE_RATE_OVERRIDES`.
**They are static snapshots** — Olive's EWMA only refreshes on ≥15 min or ≥5%
moves, so drift is slow, but re-read (or wire the socket.io feed) after big
market moves.

### 2e. Reference prices

- Pyth Hermes (spot, no key): `https://hermes.pyth.network/v2/updates/price/latest?ids[]=<feed_id>`
  — **unreachable from the build machine on 2026-09-27** (`api.pyth.network` DNS fails; hermes returns 401). The app hardcodes canonical feed IDs for SOL/BTC/ETH and also tries Olive's own proxy `https://pyth.dourolabs.app` (404 on the hermes path today). Effective fallback chain: Pyth → on-chain oracle `lastPrice` → Derive index price.
- Feed-id lookup (when reachable): `https://api.pyth.network/v2/price_feeds?query=<SYM>&asset_type=crypto`

### 2f. GitHub / SDK

No public org/repos found (`github.com/olive-exchange`, `oliveexchange` 404;
`olivefinance` has 0 repos; `Olive-Finance` is an unrelated EVM project).
No published SDK or IDL reference.

---

## 3. Probe log

### 3.0 Verification matrix — every load-bearing assumption (audit 2026-09-29)

| # | Assumption | Where in code | Status | Evidence |
|---|---|---|---|---|
| 1 | Olive call pricing: `F=S·e^(rL·T)`, `df=e^(−rL·T)` | `synth.ts` | **VERIFIED-LIVE** | UI quotes 7d + 269d, fit $0.002 (synth.test.ts fixtures) |
| 2 | Olive put pricing: `F=S·e^(−rS·T)`, `df=e^(+rS·T)` (strike accretes) | `synth.ts` | **VERIFIED-LIVE** | UI 269d $0.008 + a REAL ZEC fill 2026-09-28 (implied $345.01/put vs synth $346.70 at 32d, 0.5%) |
| 3 | Expiry 08:00 UTC both venues | adapters | **VERIFIED-LIVE** | TV symbols 1791100800000 / 1813910400000 |
| 4 | Pricing rates = borrow curve at `locked/owned` — **the variable part only; the fixed rate adds a premium, see row 78** | `marketFile.ts` | **VERIFIED-LIVE** | 4 pools; the user's fill moved ZEC rS 30%→69.5% exactly as the curve predicts |
| 5 | Custody locks: call = 1 underlying, put = K USDC | `marketFile.ts` | **VERIFIED-LIVE** | Fill locked $53.20 = K×qty exact; UI Lock display |
| 6 | Strike band ±1σ incl. rate drift, n=m=1, tenor 1–365d | `olive.ts`, config | **VERIFIED-LIVE** | UI rejection 2026-09-29, implied 1.000σ from upper bound; docs open-option |
| 7 | Olive fee `min(2.5bps × qty × ORACLE SPOT, 10% × premium)` — **superseded 2026-10-21 by row 77 (5 bp)** | `signals/engine.ts` | **VERIFIED-LIVE** (until 2026-10-21) | Fill fee $0.011628 exact; docs option-fees (pool-admin-configurable) |
| 8 | Quantity tick 1e-6 | handcheck | **VERIFIED-LIVE** | Fill `quantityNative: 31854`, decimals 6 |
| 9 | Premium flows back into custody (buying partially refills) | — (understanding) | **VERIFIED-LIVE** | Fill: `tokenOwned` +$11.00 = premium |
| 10 | Own-fill moves the pricing rate (convex >90% util) | `execution_moves_rate` flag | **VERIFIED-LIVE** | Fill: rS 30→69.5% on ~$50 |
| 11 | Derive marks = BS at quoted IV/forward/df | review scripts | **VERIFIED-LIVE** | RMS $0.05–0.09 near-dated (wings diverge — their data, flagged `iv_mark_inconsistent`) |
| 12 | Derive v3 books zeroed; legacy merge required | `derive.ts` | **VERIFIED-LIVE** | Re-checked 2026-09-29: 78/78 zeroed, 70 live on legacy |
| 13 | Derive taker fee `$0.50/order + min(3bps × notional, 12.5% × premium)` | `signals/engine.ts` | **DOCS-CONFIRMED** | docs.derive.xyz trading-fees 2026-09-29; not yet trade-verified; notional base "max(limit, index)" approximated by index |
| 14 | Close = sell owned back to pool at BS value + close fee | `direction_limited` rationale | **DOCS-CONFIRMED** | docs close-option 2026-09-29; held-to-expiry model charges open fee only |
| 15 | Settlement: payoff = oracle print at exercise; keeper auto-exercises ITM | README caveat | **VERIFIED-LIVE** (timing; was OPERATIONAL RISK) | docs exercise-option. 2026-11-15/19 re-check: every `auto_exercise` checked lands in the expiry second (Solana `getBlockTime` of the event's slot = expiry: 10/10 SOL/BTC 2026-09-26 → 11-13), and the owner's BTC-19NOV26-63000-P settled at 2026-11-19 08:00:00 UTC on spot 63,669.479 = the 07:59 Stork close (Olive 1-min candles; window 07:30–08:00 ranged 63,476–63,688). The 2026-09-19 "keepers inactive" observation no longer holds; a keeper outage remains possible (docs keepers) |
| 16 | EWMA vol: 15-min/5% refresh gates, τ=15d, NO variance floor; UI/market file uses a backend-projected blend while chain is stale | adapter vol priority | **DOCS + LIVE** | docs volatility-algorithm; on-chain word 0x88 is a seed not a floor; `blended_update` branch |
| 17 | Sell-back ≠ writing fresh options (LP role) | `direction_limited` | **DOCS-CONFIRMED** | docs close/open option pages |
| 18 | Derive settles a 30-min TWAP (vs Olive's print) | `settlementBasisUsdc` | **DOCUMENTED-ASSUMPTION** | Derive docs; not independently verified; shown as risk not cost |
| 19 | AMM depth/slippage beyond collateral | `amm_pool_depth_unknown` | **UNVERIFIED** | No size-ladder data; collateral caps bound it |
| 20 | Collateral borrow APR 8% (capital drag) | config | **ASSUMPTION** | Deliberately conservative (over-charged in the executable direction) |
| 21 | Derive margin/funding on the short leg | — | **NOT MODELED** | Documented caveat |
| 22 | SVI feed = smoothed curve; per-strike quoted IVs differ on wings | chart only | **VERIFIED-LIVE** | 187 options, RMS 2.8–17.9 vpts by expiry (2026-09-28) |
| 23 | Marginal-fill VWAP: the AMM reprices piecewise-linearly along the borrow curve as utilization moves during the fill (32-tranche integration; put premium recycling excluded; rates clamp at the top node) | `expectedFillVwap` → `expectedEntryUsdc`/`expectedTotalNetUsdc`, KPI takes min(quote, expected) | **MODEL (components verified)** | Curve evaluation + pricing conventions are #1/#2/#4 above; continuous-utilization repricing between nodes is the assumption. Guarded: model fires only when it reproduces the cycle's quoted premium at current utilization (≤2%) |
| 24 | Solana network fee `SOLANA_FEE_USDC` ($0.05) is per transaction — one tx opens the whole clip — charged once per clip with the Derive order fee, not per contract | `signals/engine.ts` totals, handcheck | **ASSUMPTION** | Deliberately high vs typical priority-fee costs; per-clip charging matches how the 2026-09-29 live fill was submitted (single tx for qty 0.031854) |
| 25 | Market file `asOf` tracks real time; a file older than 120 s (or undated) is frozen and is dropped in favour of the on-chain/Pyth fallback (`market_file_stale` caveat) | `marketFile.ts` `isMarketFileFresh`, `olive/index.ts` | **VERIFIED-LIVE** (cadence) / **ASSUMPTION** (threshold) | 3 SOL fetches 2026-10-27, asOf within 0.6 s of the request; CDN `Cache-Control: max-age=1` |
| 26 | Coincall: expiry 08:00 UTC, USDT-settled, settlement = 30-min avg index, 1 contract = 1 coin, trading halts 15 min before expiry | `venueSpecs.ts` | **DOCS-CONFIRMED** | support.coincall.com "Option Contract Specifications"; detail endpoint `multiplier: 1.0`; live expirationTimestamp 08:00 UTC (2026-10-28) |
| 27 | Coincall shorts are open to users (margin venue) | `venueSpecs.ts` canSell | **DOCS-CONFIRMED** | Standard options exchange; not yet trade-verified by us |
| 28 | Hypercall: expiry 08:00 UTC, USDC-settled, settlement = HL-oracle samples over the final 30 min (trimmed median) | `venueSpecs.ts` | **DOCS-CONFIRMED** | docs.hypercall.xyz margining/settlement; `instrument-specs` `settlement_hour_utc: 8` (2026-10-28) |
| 29 | Hypercall: RFQ provider quotes (`include_rfq_provider_quotes=true`) are the tradable two-sided book; shorts open to users | `venueSpecs.ts` quoteKind/canSell | **VERIFIED-LIVE** (quotes) / **UNVERIFIED** (fillability) | 290/504 BTC, 357/638 ETH instruments quoted by one maker 2026-10-28; no fill yet |
| 30 | Callput: expiry 08:00 UTC; calls settle in WBTC/WETH, puts in USDC; open/close blocked 30 min before expiry; keeper-fed settlement price | `venueSpecs.ts` | **DOCS-CONFIRMED** (crypto TWAP window **UNVERIFIED**) | docs.callput.app pricing + contracts; feed timestamps 08:00 UTC; `positionDeadlineBuffer` |
| 31 | Callput open-sell (writing to the OLP vault) is available to users | `venueSpecs.ts` canSell | **UNVERIFIED** | Fee schedule lists open-sell 3 bps; not trade-verified |
| 32 | Bybit / Binance (deferred — US host geo-blocked: 403 / 451): 08:00 UTC, USDT, 30-min avg index; Binance SOL `nakedSell:false` | `venueSpecs.ts` | **VERIFIED-LIVE** (from EU IP) | Research 2026-10-28; not polled until hosted where reachable |
| 33 | Coincall quotes: `/open/option/get/v1/{U}USD` whole chain; prices USD(T) per 1 coin, `markIv` fraction, `underlyingPrice` = spot index; missing side = `bid: null` (bidIv 1e-4 sentinel); ZEC unlisted (code 40034) | `adapters/coincall.ts` | **VERIFIED-LIVE** | Captured fixture test/fixtures/coincall-sol.json (2026-10-28); BS-consistent greeks |
| 34 | Coincall fees: taker 0.03% (BTC/ETH) / 0.06% (altcoins) of index notional, capped at 12.5% of premium; delivery fee min(0.015% × index, 12.5% × intrinsic), none on dailies | `signals/fees.ts` coincall | **DOCS-CONFIRMED** (not trade-verified) | support.coincall.com Trading Fees (updated 2026-10-14) + contract specs; held-to-expiry delivery fee estimated at current intrinsic |
| 35 | Coincall pairs verify independently: raw REST quote + independently written fee math reproduce the server signal | `scripts/handcheck-books.ts` | **VERIFIED-LIVE** | ETH-20261030-2600-C coincall→derive and BTC-20261029-85000-C derive→coincall: every field ✓ (2026-10-28) |
| 36 | Hypercall quotes: `options-summary` with `include_rfq_provider_quotes=true`; resting book empty, best maker bid/ask across `rfq_provider_quotes[]`; quote ts = oldest contributing `updated_at`; `mark_iv` is their vol oracle (Deribit) → ivSource model; `mark_price` 0 = no mark | `adapters/hypercall.ts` | **VERIFIED-LIVE** | Captured fixture test/fixtures/hypercall-eth.json (2026-10-28); the app UI requests the same endpoint + flag |
| 37 | Hypercall size units: `max_bid_size` "7.304682" vs `indicative_bid_size` 7.3e-6 on the same quote (×1e6 apart) — we use the maker's `max_*_size` as contracts | `adapters/hypercall.ts` | **UNVERIFIED** | Every Hypercall quote carries `single_maker` (one wallet, 0xe55b…) → HEADLINE_BLOCKING until a live fill settles units and fillability |
| 38 | Hypercall fees: 0% today; charged at the published schedule 5 bps taker + 1.5 bps settlement on index notional | `signals/fees.ts` hypercall | **DOCS-CONFIRMED** (schedule) / **UNVERIFIED** (fee base) | docs.hypercall.xyz venue-rules/fees; conservative while waived. Book-pair handcheck: hypercall→derive and derive→hypercall exact (2026-10-28) |
| 39 | Callput quotes: app feed `market-data.json` (~3.5 MB, all assets, rewritten ~every 15 s; ETag changes each time so conditional GET rarely helps) — mark, markIv (fraction), risk premia, greeks; expiry seconds at 08:00 UTC; spot = `spotIndices[U]`, forward = `futuresIndices[U]` | `adapters/callput.ts` | **VERIFIED-LIVE** | Captured fixture test/fixtures/callput-eth.json (2026-10-28); read at most once per `CALLPUT_MIN_INTERVAL_MS` (default 60 s); ~4 MB per read, served uncompressed (S3 ignores Accept-Encoding, verified 2026-10-29) → ~5.7 GB/day at 60 s, ~1.2 GB/day at 300 s |
| 40 | Callput execution ≈ mark·(1 + riskPremiumRateForBuy) to buy, mark·(1 − riskPremiumRateForSell) to sell; no size published; keeper fills later (180 s window) | `adapters/callput.ts` | **DOCS-CONFIRMED** (formula) / **UNVERIFIED** (fills) | docs.callput.app pricing-mechanism. Every quote is `indicative_quote` + `execution_fee_unknown` → HEADLINE_BLOCKING; size 0 → no clip total |
| 41 | Callput mark is NOT monotone in its published spot index: BTC-30OCT26-87000-C mark 53.36 → 47.38 (−11%) while spotIndices.BTC rose 81,477 → 81,780 (+0.37%), markIv 0.493 → 0.490, ~60 s apart | — | **OBSERVED** (2026-10-28) | Their pricer evidently references something other than the published spot (futures index / internal oracle). Reason the venue stays indicative-only |
| 42 | Callput fees: open-buy 6 bps / open-sell 3 bps + settle 2 bps of notional, each capped at 12.5% of premium | `signals/fees.ts` callput | **DOCS-CONFIRMED** (base = notional **ASSUMED**) | docs.callput.app fee schedule; book-pair handcheck callput→coincall money fields exact (2026-10-28) |
| 43 | Deribit public REST reachable from the US VPS; no key. Chain = `/public/get_book_summary_by_currency?currency=C&kind=option` (no sizes); sizes = `/public/ticker` (`best_bid_amount`/`best_ask_amount`) | `adapters/deribit.ts` | **VERIFIED-LIVE** | HTTP 200 from 192.236.184.31 (2026-10-29); fixtures test/fixtures/deribit-*.json |
| 44 | Deribit BTC/ETH read from the INVERSE book (prices coin per 1 coin; USD = price × `estimated_delivery_price` index, ticker: × `index_price`); SOL only on the USDC-linear book (`SOL_USDC-…`, USDC per 1 SOL, contract_size 10 = min clip); `BTC_USDC`/`ETH_USDC` linear books ignored; no ZEC | `adapters/deribit.ts` | **VERIFIED-LIVE** | SOL_USDC-6NOV26-98-C 4.5/4.8 vs Coincall SOLUSD-6NOV26-98.0-C 4.11/5.56 (same units); book-pair handcheck derive→deribit, callput→deribit (BTC inverse) and deribit→coincall (SOL) money fields exact (2026-10-29) |
| 45 | Deribit names `BTC-27NOV26-80000-C` / `SOL_USDC-6NOV26-98-P`, "d" = decimal point in strikes; expiry 08:00 UTC on the named date; empty side = `null` | `adapters/deribit.ts` | **VERIFIED-LIVE** | `get_instruments` expiration_timestamp 1793260800000 = 2026-10-29 08:00 UTC |
| 46 | Deribit settlement: inverse BTC/ETH settle in coin (`settlement_currency` BTC) → `settlement_asset_mismatch` vs USDC venues; SOL_USDC settles USDC; 30-min index average at 08:00 | `venueSpecs.ts` deribit | **VERIFIED-LIVE** (currency) / **DOCUMENTED-ASSUMPTION** (30-min window) | `get_instruments` settlement_currency |
| 47 | Deribit fees: taker 0.03% of underlying per contract, capped at 12.5% of premium; delivery min(0.015% × index, 12.5% × intrinsic), none on dailies | `signals/fees.ts` deribit | **VERIFIED-LIVE** (0.0003 rate: `taker_commission` on every option instrument) / **DOCUMENTED-ASSUMPTION** (caps, delivery — fee page 403 to fetchers) | Conservative side of the published schedule |
| 48 | Deribit is TRADEABLE (user is not a US person — only the VPS is US-hosted; the public API answers it). Reference-only status is now config: venues in `REFERENCE_VENUES` (default empty) get `reference_venue` (HEADLINE_BLOCKING) on every quote, and parity rows hedged there too. Request budget: one summary per underlying per cycle + ≤20 ticker reads, only for executable-candidate pairs, ≤10 req/s | `config.ts`, `scheduler.ts`, `signals/parity.ts`, `adapters/deribit.ts` | **USER DECISION** (2026-11-05; reference-only 2026-10-29 → 11-05) / rate limit **DOCUMENTED-ASSUMPTION** (credit system, ~20 req/s public) | User confirmed eligibility 2026-11-05. Episodes recorded before then keep the `reference` tier |
| 49 | Deribit dated futures (parity hedge): `get_book_summary_by_currency?currency=BTC|ETH&kind=future`, inverse, prices USD per 1 coin, one future per option expiry at 08:00 UTC (`BTC-27NOV26`); taker 0.035% (`taker_commission` 0.00035); delivery fee 0.025% ASSUMED; sizes (USD, contract_size 10) not read → `hedge_size_unverified`; SOL_USDC dated futures too thin (50.75 / 304.7) → no SOL parity | `adapters/deribit.ts`, `signals/parity.ts` | **VERIFIED-LIVE** (listing, units, taker rate) / **DOCUMENTED-ASSUMPTION** (delivery fee) | 2026-10-29; live reversal BTC-20261031-79500 recomputed from raw Coincall + Deribit quotes: put leg exact, call/future differences = quote drift between cycle and re-fetch |
| 50 | Coincall's chain endpoint (`/open/option/get/v1/{U}USD`) is served from cache replicas of different ages and has no timestamp: a read may replay an older snapshot. Adapter fingerprints each snapshot, re-asks (≤3 reads) while the newest is >20 s old, stamps quotes with the snapshot's first-seen time and flags `stale` past 20 s | `adapters/coincall.ts` | **VERIFIED-LIVE** | From the VPS 2026-10-30: 51 ETH reads 2 s apart → 10 distinct snapshots, 41 replays, oldest replay 58.5 s (p50 19 s); a new snapshot every ~11 s. Every one-cycle book-pair spike >$500 in the episode log (e.g. ETH-20261031-2150-P coincall→deribit $1,593 at 01:30:40, ETH-20261102-2150-C derive→coincall $961 at 00:21:53) fell inside a ≥1%/min move with the Coincall leg on the lagging side |
| 51 | Olive model vol when the market file is briefly unavailable: reuse the last live file vol for up to 15 min (caveat `model_vol_last_live`), then the `OLIVE_VOL_OVERRIDES` pins | `adapters/olive/index.ts` `pickModelVol` | **DOCUMENTED-ASSUMPTION** (drift measured live) | Box signals 2026-10-29 06:26 → 10-30 19:20: live vol moved ETH 0.446→0.467, BTC 0.324→0.34x, SOL 0.53→0.55 in ≤0.005 steps; ~2% of cycles fell back to pins ETH 0.53 / BTC 0.49 / SOL 0.69 for every Olive row at once (6.5–15 vols off live). Those rows already carried `fill_model_skipped`, so the headline was unaffected; table, vol views, LP-only counts and history were not |
| 52 | Olive spot from the market file: `ticker[{symbol:'{U}/USD'}].price` when present, else `state.payload.snapshot.executionOracle.base.price` (Stork fast feed Olive executes against) only when `label` = `{U}/USD` and `isFresh` = true | `adapters/olive/marketFile.ts`, `scripts/handcheck.ts` | **VERIFIED-LIVE** | From ~2026-10-31 06:00 UTC every file (BTC/ETH/SOL/ZEC) ships `ticker: []` and the realtime socket sends no tickers; the server fell back to `spot_from_derive_index` and the 2026-11-05 handcheck refused ("spot or vol missing"). 2026-11-05 09:45 UTC: executionOracle BTC 80262.63 (Derive index 80232), ETH 2411.60, SOL 96.53, ZEC 1317.6, all `status: fresh`, age 0 s, maxAge 100 s |
| 53 | OKX options endpoints (public REST v5, no key): `public/instruments` (cached 10 min), `market/tickers` (bidPx/askPx/bidSz/askSz, whole family), `public/opt-summary` (markVol fraction, fwdPx), `public/mark-price` (markPx), `market/index-tickers` (idxPx). Coin-margined families only: BTC-USD, ETH-USD (no SOL, no USDC family). Ids `BTC-USD-261106-79750-C`, expiry 08:00 UTC (= `expTime`). Empty side = `""` | `adapters/okx.ts` | **VERIFIED-LIVE** | Captured fixture test/fixtures/okx-btc.json (2026-11-05 13:16 UTC); from the US host and a non-US workstation: BTC 696 / ETH 692 instruments, 642 / 659 two-sided |
| 54 | OKX units: prices are coin per 1 coin → USD = price × index; sizes are contracts × `ctVal` × `ctMult` coin (BTC: 1 × 0.01 = 0.01 BTC per contract) | `adapters/okx.ts`, `handcheck-books.ts` | **VERIFIED-LIVE** | Black-Scholes at OKX's own fwdPx and markVol reproduces markPx × idxPx: 79750-C $462.28 vs $462.05, 79750-P $529.82 vs $529.87 (fixture). Docs: order `sz` "refers to the number of contracts" |
| 55 | OKX fees: taker 0.03% of underlying notional (Lvl 1), capped at 7% of premium (cap 12.5% → 7% on 2025-05-15); exercise fee min(0.02% × notional, taker rate × notional, 7% × settlement value) on exercised options, none on daily (non-Friday) expiries — the model charges it on every expiry (no weekday in the fee context): conservative | `signals/fees.ts` okx, `handcheck-books.ts` | **DOCS-CONFIRMED** (not trade-verified) | okx.com/en-us/help/trading-fee-rules-faq (updated 2026-09-09, §15 formulas); okx.com/en-us/help/okx-to-adjust-parameters-for-options-fee-calculation; Lvl 1 rates from okx-to-adjust-options-trading-fees (2025) |
| 56 | OKX settlement: coin-settled (`settleCcy` BTC/ETH) → `settlement_asset_mismatch` vs USDC venues; settlement averaging window 0.5 h and a 30-min pre-expiry trading cutoff are ASSUMED (not stated in the docs/help pages read) — the cutoff is deliberately conservative | `shared/src/venueSpecs.ts` okx | settlement asset **VERIFIED-LIVE** / window + cutoff **DOCUMENTED-ASSUMPTION** | `settleCcy: "BTC"` in the instruments fixture; fee FAQ and the docs-v5 page carry no settlement-method or halt text |
| 57 | OKX rate limits (per IP, docs-v5): market/tickers 20 / 2 s, public/opt-summary 2 / 2 s, public/mark-price 10 / 2 s, market/index-tickers 20 / 2 s. Adapter: 4 reads per underlying per cycle (instruments cached), general limiter 5 / 2 s, opt-summary 1 / 2 s | `adapters/okx.ts` | **DOCS-CONFIRMED** | okx.com/docs-v5/en/ "Rate Limit" lines for each endpoint (read 2026-11-05) |
| 58 | Gate options endpoints (public REST v4 `https://api.gateio.ws/api/v4`, no key): `/options/contracts?underlying={U}_USDT` (cached 10 min) and `/options/tickers?underlying={U}_USDT` (bid1/ask1 price + size, mark_price, mark_iv fraction, index_price, underlying_price = the expiry's forward). Names `BTC_USDT-20261109-79500-C`, expiry 08:00 UTC (= `expiration_time`, seconds). Empty side = price `"0"`. Unlisted underlying: contracts 400 `CONTRACT_NOT_FOUND`, tickers 400 `INVALID_PARAM_VALUE` → empty chain. Listed: BTC ETH SOL XRP BNB DOGE HYPE XAUT SUI ADA LTC CL (no ZEC) | `adapters/gate.ts` | **VERIFIED-LIVE** | Fixtures test/fixtures/gate-{btc,sol}.json (2026-11-05); live: BTC 612 / ETH 604 / SOL 256 contracts; field meanings from Gate's SDK model docs (gateapi-python docs/OptionsTicker.md, OptionsContract.md) |
| 59 | Gate units + fees: prices USDT per 1 coin; sizes = contracts × `multiplier` coin (BTC/ETH 0.01, SOL/HYPE/LTC 1, BNB 0.1, XRP/SUI 10, ADA 100, DOGE 1000, XAUT 0.01). Fees from each contract's own fields: `taker_fee_rate` 0.03% (BTC/ETH) / 0.05% (others) of notional capped at `price_limit_fee_rate` 12.5% of premium; `settle_fee_rate` 0.015% (0 on `tag: day`) capped at `settle_limit_fee_rate` 12.5% — formula reading is ours; the settle fee is charged on every expiry (conservative) | `adapters/gate.ts`, `signals/fees.ts` gate, `handcheck-books.ts` | units **VERIFIED-LIVE** / fee formula **DOCUMENTED-ASSUMPTION** (rates live, not trade-verified) | BS at Gate's forward + mark_iv reproduces BTC 79500-C/P marks within 3% per 1 BTC (fixture); BTC 87000-P mark 6730.9 vs intrinsic ~6690 per coin; fee fields surveyed on all 12 underlyings 2026-11-05. Gate's docs pages refuse automated reads (HTTP 403) |
| 60 | Gate settlement: USDT-settled → `settlement_asset_mismatch` vs USDC venues; settlement averaging 0.5 h and a 30-min pre-expiry cutoff are ASSUMED (conservative; not readable from Gate's docs) | `shared/src/venueSpecs.ts` gate | asset **VERIFIED-LIVE** (USDT families) / window + cutoff **DOCUMENTED-ASSUMPTION** | — |
| 61 | Gate rate limit: 200 req / 10 s per public endpoint per IP; adapter ≤ 20 / 10 s, one tickers read per underlying per cycle | `adapters/gate.ts` | **DOCS-CONFIRMED** | gate.com/docs/developers/apiv4/en/ "Frequency limit rule" |
| 62 | Olive pool watcher (hedge map updated 2026-11-06: + Paradex BTC/ETH/SOL/HYPE/ZEC, Derive XRP/HYPE, Hypercall NVDA): `https://olive.exchange/public/markets.json` lists every market (`symbol` `SOL/USD`, …; 71 incl. USDC/EURC quote assets); each market file gives free call capacity (free underlying × execution-oracle spot) and put capacity (free USDC). Hedge venues per Olive market are a static map measured from each venue's public API (Coincall getInstruments, Gate contracts, Deribit/OKX instruments, Callput feed) — PAXG→XAUT and xStock→stock (TSLAX→TSLA, …) are proxy mappings, not the same instrument | `server/src/olivePools.ts`, `/api/olive-pools` | listing + capacity **VERIFIED-LIVE** / hedge map **VERIFIED-LIVE 2026-11-05/06** (static: re-measure when venues list or delist) | Live sweep 2026-11-06: 69 markets in 20 s; SOL calls $4.6k / puts $2.7k, BTC $2.3k / $3.0k, TSLAX $1.5k / $713, ETH $1.5k / $150, DOGE $901 / $367; BNB/XRP/HYPE ~$0; PAXG oracle unavailable. Alerts only on an upward threshold crossing from a known capacity, or an oracle revival on a pool with capacity ≥ threshold that is not a session-bound stock wrapper; a failed file read keeps the last good snapshot; the first sweep is a baseline (2026-11-07: one sweep of failed reads made 26 markets alert "live again" and TSLAX "funded (was $0)" — fixed) |
| 63 | Olive wrapper markets: the app's underlying maps to a different Olive market (`OLIVE_SYMBOL_MAP`, default XAUT→PAXG, SPY→SPYX, QQQ→QQQX, TSLA→TSLAX, NVDA→NVDAX, META→METAX, GOOGL→GOOGLX, AAPL→AAPLX, AMZN→AMZNX, MSFT→MSFTX, COIN→COINX, HOOD→HOODX, CRCL→CRCLX, MU→MUX, SKHY→SKHY, SPCX→SPCXX). Market file, oracle label, Pyth and on-chain vol reads use the Olive symbol. Every pair with an Olive leg on such an underlying carries `wrapper_basis` (HEADLINE_BLOCKING): the Olive option settles on the wrapper, the hedge on the stock / XAUT, and that basis is unmeasured | `config.ts`, `adapters/olive/index.ts`, `scheduler.ts` `underlyingFlags` | mapping **VERIFIED-LIVE** / basis **UNVERIFIED** | 2026-11-05: SPYX 772.84 on Olive vs SPY 767.80 on Coincall (0.65%); local run 2026-11-06: TSLA 452 rows (Callput + Olive TSLAX), NVDA 430 (Hypercall + Callput + Olive), XAUT 258 (Derive + Gate + Coincall + Olive PAXG, whose execution oracle is unavailable → spot substituted, `spot_from_derive_index`) |
| 64 | Stock trading hours: underlyings in `STOCK_UNDERLYINGS` carry `market_closed` (HEADLINE_BLOCKING) outside the NYSE regular session — 09:30–16:00 America/New_York Mon–Fri, minus holidays, 13:00 on early-close days; 2026–2027 calendar hard-coded, every day after 2027-12-31 counts as closed | `shared/src/marketHours.ts`, `scheduler.ts` | **DOCUMENTED-ASSUMPTION** (published NYSE calendar, not fetched) | Olive's xStock execution oracles report "source state is degraded" outside the session, and Olive keeps quoting while the stocks and Callput's stock options don't trade |
| 65 | Paradex dated options (public REST `https://api.prod.paradex.trade/v1`, no key): `GET /markets` (cached 10 min: symbol `BTC-USD-7NOV26-76000-C`, option_type, strike_price, expiry_at ms, funding_period_hours 0, trading_mode, settlement_currency USDC) + `GET /markets/summary?market=ALL` (bid/ask USD per coin, bid_size/ask_size in coin, mark_price, mark_iv fraction, underlying_price = spot), one ALL read per cycle shared by every underlying. Crypto options expire 08:00 UTC; TradFi (XAU, CL, US100, US500, META, MSTR, MU, SPCX) at 16:00–21:00 UTC → only BTC ETH SOL HYPE ZEC NEAR are read (the grid keys on the 08:00 expiry). Empty side = `""` | `adapters/paradex.ts` | **VERIFIED-LIVE** | Fixture test/fixtures/paradex-btc.json (2026-11-06); live: BTC 1056 / ETH 1038 / SOL 796 / HYPE 636 / ZEC 252 contracts, 9,868 dated options, 0 perpetual; expiry-hour survey per base; docs: order sizes "in base currency"; BS at underlying_price + mark_iv reproduces marks within 3% (fixture) |
| 66 | Paradex fees: retail 0% maker/taker; Pro / API taker 0.01% (market `fee_config.api_fee`), "capped at 12.5% of the option price"; the rate's base is not stated → modelled as 0.01% of notional. A 0.0075% settlement fee applies to positions open at delisting — not ruled out at expiry, so it is charged on ITM legs | `signals/fees.ts` paradex, `handcheck-books.ts` | **DOCS-CONFIRMED** rates / base + expiry fee **DOCUMENTED-ASSUMPTION** (conservative) | docs.paradex.trade/trading/trading-fees.md (read 2026-11-06) |
| 67 | Paradex settlement: cash in USDC on a 30-min TWAP of the Paradex spot oracle ending at expiry (European); no pre-expiry halt documented → 30-min cutoff assumed (conservative) | `shared/src/venueSpecs.ts` paradex | settlement **DOCS-CONFIRMED** / cutoff **DOCUMENTED-ASSUMPTION** | docs.paradex.trade/trading/dated-options/overview.md |
| 68 | Paradex rate limits: public endpoints 1500 req/min per IP; unfiltered /markets and /markets/summary?market=ALL draw on a per-client budget (429 + Retry-After). Adapter: ≤ 10 req / 10 s, one ALL summary per cycle (5-s shared cache), markets cached 10 min | `adapters/paradex.ts` | **DOCS-CONFIRMED** | docs.paradex.trade/api/general-information/rate-limits/api.md; get-markets.md |
| 69 | DEFERRED — Delta Exchange (global): options expire **12:00 UTC** (BTC 249, ETH 58 live; USDT-settled, contract_value 0.001 BTC / 0.01 ETH; maker/taker 0.015%, premium cap 7.5%) — a different contract from every 08:00 venue, so it could only ever match as `mismatched_legs`. Delta India (Indian residents) not considered | — (no adapter) | **VERIFIED-LIVE** (reason for deferral) | `GET api.delta.exchange/v2/products?contract_types=call_options,put_options` settlement_time survey, 2026-11-06 |
| 70 | **SUPERSEDED for Aevo by row 91** (`/options-chain` per expiry is a bulk book read; Aevo integrated 2026-11-22). DEFERRED — Aevo and Thalex: no bulk book endpoint (Aevo `/markets` has mark only, `/orderbook` per instrument; Thalex `/public/ticker` per instrument, `all_tickers` 404), and their books do not improve exits. Sample of 28 near-ATM BTC/ETH 1–10d contracts vs the best OKX/Deribit bid: Thalex beat it once (where OKX/Deribit had no bid), Aevo never (no bid on 21/28). Both expire 08:00 UTC; would need WebSocket ticker feeds to cover the chain | — (no adapter) | **VERIFIED-LIVE** (reason for deferral) | Live sample 2026-11-06 ~13:00 UTC (Thalex /public/ticker, Aevo /orderbook vs OKX tickers + Deribit book summary) |
| 71 | REJECTED after live probe — **Premia v3** (Arbitrum): underwriter vaults are live and funded (on-chain `totalAssets`, 2026-11-06: WBTC calls 3.87 BTC ≈ $294k, WETH calls 46.9 ETH ≈ $105k, WBTC/WETH puts ≈ $22k/$23k USDCe; 22 vaults ≈ $490k), and `getQuote` (read-only eth_call via arb1.arbitrum.io) answers — but at **2–3× the market**: ETH 13NOV26 2300-C $75.26 vs Deribit ask $33.43, 2200-C $124.01 vs $79.11, 2200-P $93.14 vs $49.03, 2100-P $59.18 vs $22.29. Vaults only sell, so the cheap-side (buy) edge does not exist; the orderbook API (orderbook.premia.finance) answers 503 and the app's subgraph is a private Alchemy endpoint. Revisit only if vault pricing changes | — (no adapter) | **VERIFIED-LIVE** (reason for rejection) | Deployment @premia/v3-abi/deployment/arbitrum.json (VaultRegistry 0xBB74…F3b9, pSV-WETH/USDCe-C 0xbae4…8e1B, -P 0xD469…A52a); quotes premium in collateral-token units (WETH 18 dp, USDCe 6 dp) |
| 72 | NO-GO now — **Kyan** (Arbitrum, "Premia V4"): order book + RFQ, BTC ETH ARB. The options chain needs an API key (`x-apikey`, OpenAPI `security: ApiKeyAuth`); only sandbox/staging hosts are documented and both answer 502/503 (Cloudflare outage notice in the app); the app's own banner announces "Open positions will be auto-closed at midnight UTC" with peer-to-peer trading after — the venue is changing model. Revisit after the switch | — (no adapter) | **VERIFIED-LIVE** (2026-11-06) | docs.kyan.blue reference/getoptionschain.md; app.kyan.blue banner and network hosts |
| 73 | CANDIDATE — **Rysk** (HyperEVM + Ethereum): the app shows only an "Earn" flow — users sell covered calls / cash-secured puts for upfront premium on HYPE variants, UBTC, UETH, USOL, PURR, WBTC, WETH, XAUT; pricing, fees and any API not published. **NO-GO for now** (no readable quotes); revisit if an API appears — it would be a sell venue for Olive-bought options | — | **UNVERIFIED** | app.rysk.finance (read 2026-11-06) |
| 74 | CANDIDATE — **Stryke** (Arbitrum, Base, Robinhood Chain): CLAMM options priced off Uniswap v3 liquidity (not a model vol) plus a tokenized-stock "Premarket" (TSLA NVDA MSTR CRCL SPY); docs unreadable (GitBook redirect empty), no API found. **NO-GO for now**; the stock Premarket is worth a recheck with Olive's xStocks | — | **UNVERIFIED** | stryke.xyz, clamm.stryke.xyz (read 2026-11-06) |
| 75 | REJECTED — **Typus** (Sui): options sold by Dutch auction out of vaults (no standing quote to compare), fees 10–15% of option price, SUI-ecosystem underlyings. **Panoptic**: perpetual options paid by streamia (no expiry) — a different instrument from dated options | — | **UNVERIFIED** (docs only; enough to reject) | docs.typus.finance options-specifications, modified-dutch-auction; panoptic.xyz/docs faq, product/streamia |
| 76 | Olive realtime ticker stream (`subscribe_ticker` → `tickerPriceSnapshot`, ~1 s Stork spot) is RETIRED upstream: the gateway's `connected` ack no longer lists the event and nothing is pushed. The client reconnected every ~24 s while reporting `ok` health; spot falls back to the market file (row 52). `OLIVE_REALTIME=0` on the box; the 1 % early re-price trigger is inactive without it | `adapters/olive/realtime.ts`, `api/server.ts` `buildHealthRollup` | **VERIFIED-LIVE** (absence) | 2026-11-11 40 s socket probes from a home IP and from 192.236.184.31: ack lists 8 events, none a ticker; silent journal since 2026-10-27 18:52 UTC |
| 77 | Olive option (and Simple Chooser) open fee = `min(5 bp × qty × ORACLE SPOT, 10% × premium)` since 2026-10-21 11:21 UTC (was 2.5 bp, row 7). Configurable (`OLIVE_FEE_NOTIONAL_BPS`, default 5; `OLIVE_FEE_PREMIUM_PCT`, default 10) because the docs call it pool-admin config. The golden replay keeps 2.5 bp: it replays a cycle recorded before the change, with its own stored `signalConfig` | `config.ts`, `scheduler.ts` `feeConfig`, `signals/fees.ts`, `scripts/handcheck.ts` | **VERIFIED-LIVE** | `/public/analytics/transactions.json` (SOL/BTC/ETH pools, read 2026-11-17): 156 option opens — `tradeFeeUsd / (qty × executionSpotPrice)` = 2.500 bp through 2026-10-21, 4.999–5.000 bp on every non-premium-capped fill since (latest 2026-11-17 16:09). E.g. SOL 69-C 2026-11-15 08:24:03: 25.000279 × 70.3168 × 5 bp = 0.878970 vs recorded 0.878968 (`test/olive-fee.test.ts`). docs protocol/pool-parameters "Option fee 0.05%"; docs exotics/fees chooser "min(0.0005 × Size, 0.10 × PremiumValue)" |
| 78 | Olive fixed rate (options, choosers, expiry futures) = variable curve at `locked/(owned − pendingEscrow)` (whole bps, floored) **+ premium** `round_half_up(β·U2d·t/(10000·(t+τ)))`, β = `poolAccount.fixedRateBetaBps` (2500), `U2d = timeValue/(owned·365 d)`, `τ = timeValue/liveExposure` (`poolAccount.fixedRateStates[0]` token, `[1]` USDC; β changed 2500 → 10000 on 2026-11-17 and is read live, row 79). An order pays the Simpson average of that quote over its own lock (split at the kink only, not at the 100% node), floored at r(0); an option's window is the lock of `q0 = premium / p(r0)` (one re-pricing step), so it exceeds the real lock. Zero-size quotes and strike bounds use r(0) at the quote's tenor. Applied only when the market file carries the fixed-rate state; otherwise the prior curve-only model (the golden replay predates it) | `shared/src/math/olive.ts` (`fixedRatePremiumBps`, `oliveOrderRateBps`, `expectedFillVwap` `fixedRate`), `marketFile.ts`, `adapters/olive/index.ts` `tenorRates`, `signals/olive.ts`, `scripts/handcheck.ts` | **VERIFIED-LIVE** | docs liquidity/interest-rates, trading/options/open-option (2026-11-15/19). Each fill recomputed from its `transactions.json` `canonical.custodyEffects` + the hourly `state-history` U2d/τ: expiry futures 19/20 exact, 20/20 ≤ 3 bp (2026-10-26 → 11-02; a $241 SOL long r(0) 877 → 959); options 50/73 exact, 57/73 ≤ 3 bp (2026-10-20 → 11-19; misses mostly ≤ 80 bp with a 10–52 min-old snapshot, one SOL 75-C −1,085 bp unexplained). Display check: SOL 30-d `fixedRateLongBps` 9822 = 9684 + 138. On the owner's 8 fills (2026-11-15/16, $238 premium) the app's displayed zero-size quote was $9.69 short; the curve-only fill model $0.86 short; with the 2.5 bp fee, $3.43 more |
| 79 | **Olive changed its rate parameters on 2026-11-17** (no announcement; docs updated): β 2500 → **10000** at ~10:30–10:44 UTC (read live from `fixedRateBetaBps`), and at ~10:45–10:59 UTC the variable curve became **quadratic above the 75% kink** — `r = r_k + (r_max − r_k)·((U − U_k)/(1 − U_k))²` — with r_max 170% asset / 160% USDC (was linear to 120% / 60%). The market file publishes the nodes (`borrowRateCurve`, now ending 10000→17000 / 10000→16000; the old `u32::MAX→1` trailing point disappeared) but **not the shape**, so the shape is config: `OLIVE_RATE_CURVE_SHAPE` (default `quadratic`); data without a shape (recordings, the golden replay) evaluates linearly. Displayed rates now floor utilization and rate to whole bps like the program | `shared/src/math/olive.ts` `curveRateBpsAt(…, shape)`, `config.ts`, `marketFile.ts`, `adapters/olive/index.ts`, `signals/olive.ts`, `scripts/handcheck.ts` | **VERIFIED-LIVE** (shape + date) / shape source **DOCUMENTED-ASSUMPTION** (config, not in the file) | `/api/v1/markets/{pool}/state-history?range=1w` (read 2026-11-19): every above-kink bucket matches exactly one model — SOL 382 old-linear then 382 quadratic, BTC 471 + 221, ETH 152 + 112, none unexplained; SOL last linear 2026-11-17 10:44:57, first quadratic 10:59:57 (6412 → 4919 bp at 86.03% util); fixed rate 6517 → 6831 bp at 10:44:57 with the variable part unchanged (premium ×4). Live parity 2026-11-19 10:24 UTC, app vs Olive state-history: variable SOL 4984/7685 vs 4983/7677 (before the floor fix), BTC 11274 vs 11266, ETH 15007 = 15007; 30-d premium identical on all three. Fills after the change: SOL 75-C 2026-11-17 16:09 (the −1,085 bp outlier under the old rules) exact, ETH 1800-C ±1 bp, ETH 1700-P +37, BTC 66750-C +148 and ETH 1880-C +168 bp (model above stored; snapshot 5–9 min old, one intervening close explains 13 bp) — those two UNVERIFIED. Before this fix the app evaluated the curve linearly: SOL token side 86.9% vs Olive's 49.8% on 2026-11-19, overpricing Olive options (understating buy-Olive edge) |
| 80 | Stock + RWA coverage (2026-11-19): Olive has 24 non-crypto markets; **16 have a hedge venue** and are in the `.env.example` `UNDERLYINGS`: TSLA NVDA SPY QQQ META GOOGL AAPL AMZN MSFT COIN HOOD CRCL MU SKHY SPCX (Callput `market` + `spotIndices` list all 15; Hypercall `/markets` lists AAPL META MSFT MU NVDA SPCX, plus GOLD SP500 WTI BABA ANT BOT not mapped) and XAUT (Olive PAXG; row 63). TSMX AVGOX LLYX AMDX ASMLX JNJX MSTRX SLVON have no hedge venue (no rows). Hypercall stock options expire **21:00 UTC** (16:00 ET close; AAPL `expiry` 1795122000), crypto 08:00 — the adapter uses each instrument's own `expiration_timestamp`. Hypercall `getChain` skips underlyings absent from its `/markets` listing (cached 10 min; listing unavailable → queries every underlying as before) — 14 of the 20 configured underlyings would otherwise cost a rate-limited read per cycle (~8 s queued per 15 s cycle). Olive pool capacity at 16:07 UTC: TSLAX $1,676 calls / $713 puts, METAX $257 / $84, SPYX $191 / $100, NVDAX $168 / $87, GOOGLX $84 / $13, the rest $0; PAXG oracle unavailable (`redis_price_replica`). **Wrapper basis, first measurement** (Olive canonical Stork price vs Callput `spotIndices`, 8 reads 60 s apart, 2026-11-19 ~16:07–16:14 UTC, US session): mean MSFT +64 bp (sd 7), SPY +43 (18), AAPL +33 (4), QQQ +24 (8), MU +24 (19), META +20 (7), GOOGL +11 (8), AMZN −11 (7), TSLA −8 (11), NVDA +6 (8), CRCL +3 (20), HOOD −1 (22), COIN 0 (23); a common move across all names of up to +38 bp in single reads points at feed-timing differences, so the per-name offsets mix real wrapper premium with Callput index lag | `.env.example`, `adapters/hypercall.ts` `listedUnderlyings`, `config.ts` OLIVE_SYMBOL_MAP / STOCK_UNDERLYINGS defaults | coverage + expiries + capacity **VERIFIED-LIVE** / wrapper basis **UNVERIFIED** (one 8-minute window; `wrapper_basis` stays headline-blocking) | Live reads 2026-11-19: `olive.exchange/public/markets.json` + each market file; Callput S3 `market-data.json`; `api.hypercall.xyz/markets`; scratchpad `wrapper_basis.mjs` |
| 81 | Olive opens an option only while its expiry is **more than one day away** (docs trading/options/open-option: "Expiry time cannot exceed one year and must exceed one day"; tenor 1–365 d already in row 6) → `VENUE_SPECS.olive.tradingCutoffMs` = 24 h, so every pair whose Olive leg is inside 24 h of expiry carries `trading_cutoff` (non-executable, headline-blocking). The app's Olive leg is always a buy; selling an owned option back stays possible until expiry but is not modelled. Before this the cutoff was 0: on 2026-11-20 16:28 UTC the live server listed 24 Olive pairs expiring in 15.5 h, 8 counting toward the headline (e.g. buy Olive BTC-21NOV26-58500-C / sell Coincall, $16.25), and the owner's attempt to buy a sub-24 h Olive option was refused. Golden replay updated: its 20 signals at 23.9 h (12 SOL, 8 ETH, recorded cycle) gain `trading_cutoff`; 8 ETH scores drop (re-ordering) and 6 ETH lose `isOpportunity`; no row and no money field changes | `shared/src/venueSpecs.ts`, `signals/engine.ts` (existing cutoff check), `test/fixtures/golden-olive-derive.json`, `test/signals.test.ts` | **DOCS-CONFIRMED** + owner's refused order 2026-11-20 | docs open-option (read 2026-11-19); live `/api/opportunities` 2026-11-20 16:28 UTC |
| 82 | Hypercall single-maker RFQ quotes can be **far off Hypercall's own model and still fill at the quote**: on 2026-11-20 the one BTC maker bid $195.03 for BTC-20261127-46000-P while Hypercall's `theoretical_price` (its model at `mark_iv`, published per instrument even with no maker quote) was ~$48; the owner sold 0.01 by RFQ at $195.026 with zero fees, and the maker had withdrawn that strike by ~17:19 UTC (~40 min later; the remaining bids ≤3% above model). The adapter now carries `theoretical_price` as `OptionQuote.theoreticalPrice` (informational, never a price). `single_maker` stays headline-blocking — one 0.01 fill is not size evidence — but a separate **maker-quote alert lane** (`MAKER_ALERTS`, default on) posts any venue pair whose ONLY headline-blocking flag is `single_maker`, both legs executable, net ≥ `MAKER_ALERT_MIN_NET_USDC` (5) per contract and ≥ `MAKER_ALERT_MIN_TOTAL_USDC` (10) at the clip, checking each row's best pair and its alternatives; optional `MAKER_ALERT_MIN_THEO_MULTIPLE` gate; own 10-min cooldown; never touches KPIs or the headline digest. At 2026-11-20 19:00 UTC the live server had 69 such pairs and none net-positive, so the default thresholds are quiet in normal markets | `adapters/hypercall.ts`, `shared/src/types.ts` `theoreticalPrice`, `alerts.ts` `findMakerQuoteHits`, `config.ts` `MAKER_ALERT_*`, `scheduler.ts`, `test/maker-alerts.test.ts` | `theoretical_price` **VERIFIED-LIVE** (830/830 BTC instruments) / maker fill at quote **VERIFIED-LIVE** (one 0.01 fill) / fillability at size **UNVERIFIED** | owner's RFQ fill 2026-11-20 ~16:40 UTC; live `options-summary` + `/api/opportunities` 2026-11-20 19:00 UTC |
| 83 | Hypercall portfolio margin for a short option after an RFQ fill: mark = Black-Scholes at `mark_iv`, 5% rate; scanning risk = largest **weighted** loss over 17 (spot, vol, weight) scenarios (±4/8/12% spot with vol −15…+45%; ±25% at weight 0.6, ±40% at 0.35); IM = max(scanning, 1.5% × strike) + 1% × spot within 48 h of expiry; MM = 0.85 × IM. Resting sell orders reserve more (the unweighted highest scenario price — ~$11.5k vs ~$3.8k per BTC 46000-P contract on 2026-11-20). The maker-quote alert shows this per-contract IM/MM as an estimate when the maker leg is a Hypercall short | `signals/hypercallMargin.ts`, `alerts.ts` `formatMakerHit` | **DOCS-CONFIRMED** + calibrated: the model gives $38.25 scanning for the live 0.01 short BTC-20261127-46000-P (spot 59,447, IV 92%) vs **$38.04** from Hypercall's portfolio API (0.6%) | docs margining/portfolio-margin, pm-risk-parameters, margin-floor (read 2026-11-20); portfolio API 2026-11-20 16:41 UTC |
| 84 | A maker venue's `iv` is its **oracle**, not the vol implied by the maker's quote (Hypercall `mark_iv` = Deribit's, row 28) — so the engine's vol-consistency rule (sell-venue IV ≥ buy-venue IV) hid any rich single-maker bid whenever the book venue's mark IV sat above the oracle's. On 2026-11-20 ~18:30 UTC, of 376 BTC contracts listed on both Hypercall and Deribit, Deribit's mark IV was **above** Hypercall's on 208 (55%; median gap 0.07 vol pts) — 'buy Deribit, sell to the Hypercall maker' was never evaluated there, however rich the bid. Now a pair is also a candidate when a `single_maker` leg's price crosses the other book (maker bid > book ask, or book bid > maker ask), flagged `iv_inverted` (informational; its mark-IV spread is negative). Separately, pairs with a book flag (wide/thin/one-sided) rank last and could fall outside the top-3 alternatives; Hypercall maker quotes are often like that (2026-11-20: 96/491 BTC quotes wider than 20%, 89 under 0.1 contracts). So up to two **net-positive** single-maker pairs beyond the top 3 now always ride along as alternatives, and the maker-quote lane tolerates `wide_book` / `thin_book` / `one_sided` when the hedge leg's own book is two-sided, ≥ `MIN_BOOK_SIZE` and ≤ `MAX_REL_BOOK_WIDTH`. Neither changes a row's best pair, the KPIs or the golden replay (`single_maker` stays headline-blocking) | `signals/engine.ts` `crossesSingleMaker` / `makerExtras`, `alerts.ts` `MAKER_LEG_BOOK_FLAGS` / `hedgeBookClean`, `test/signals.test.ts`, `test/maker-alerts.test.ts` | **VERIFIED-LIVE** (IV ordering + quote widths, one snapshot) | Hypercall `options-summary` BTC + Deribit `get_book_summary_by_currency` BTC, 2026-11-20 ~18:30 UTC |
| 85 | Callput keeper requests on Base (owner's two, 2026-09-27; `PositionManager` 0x83B0…54af): every open request pays **0.00006 ETH** as `msg.value` (wrapped to WETH by the position manager), cancelled requests included → `fees.ts` callput `perOrder` = `CALLPUT_EXECUTION_FEE_ETH` (0.00006) × the previous cycle's ETH spot, 0.24 USDC (0.00006 ETH at $4,000, high side) when no spot is known; `execution_fee_unknown` retired. The keeper is fast: request `0xb86f…` (21:14:57 UTC, BTC 28SEP26 89000/92000 call spread, 1.049099 USDC in, minSize 0.78) was **cancelled 4 s later** with the full 1.049099 USDC refunded (`0x3784…`); request `0x62ee…` (21:23:11 UTC, 85000/85500 call spread, 0.800517 USDC in, minSize 0.0078) was **executed 6 s later** (`0xc074…`, 3 blocks) for 0.01045202 spread units. Callput's UI shows avg price $67.01 → premium 0.7004, fee ≈ 0.1001 = 12.5% of the amount paid (14.3% of the net spread premium — consistent with the 12.5% cap of row 42 applied per spread leg; leg prices not observed). A minSize the keeper cannot meet cancels rather than partially fills. Not evidence for: open-sell (row 31; both are buys of a spread), the single-option price formula (row 40), or a size limit | `signals/fees.ts` callput `perOrder`, `CALLPUT_EXECUTION_FEE_*`, `config.ts` `CALLPUT_EXECUTION_FEE_ETH`, `scheduler.ts` `feeConfig`, `adapters/callput.ts`, `test/callput.test.ts` | keeper fee + latency + cancel refund **VERIFIED-LIVE** (2 requests) / spread fee split **UNVERIFIED** | Base txs 0xb86ff721…, 0x62eeeaed…, 0x37840ea4…, 0xc074c1e5… (receipts via public RPC, 2026-11-20); owner's Callput history screenshot |
| 86 | A venue that publishes **no quote size** (`VENUE_SPECS.sizeUnpublished`, Callput: vault-filled requests, row 40) gets `size_unknown` (HEADLINE_BLOCKING, not non-executable) instead of `thin_book`, and its size counts as **unknown (null), not 0** — so its pairs can be opportunities in the table while staying out of KPIs, alerts and episodes; no clip total, no Olive capacity cap on an unknown size, not persist-worthy (size null). Before this every Callput pair was `thin_book` (non-executable): on 2026-11-20 19:23 UTC, 10 stock underlyings hedged only by Callput (TSLA SPY QQQ GOOGL AMZN COIN HOOD CRCL MU SKHY, 1,402 signals, 0 opportunities) never reached the opportunities view | `shared/src/venueSpecs.ts`, `shared/src/signal.ts`, `signals/engine.ts`, `test/signals.test.ts` | **VERIFIED-LIVE** (Callput publishes no size; counts from the live server) | Callput `market-data.json` (no size field); live `/api/overview` 2026-11-20 19:23 UTC |
| 87 | **Callput currently trades only call and put spreads.** Docs traders/instruments-strategies-and-collateral: the protocol encodes eight strategy families (buy/sell call, put, call spread, put spread) but "Currently, Callput only providing Call & Put Spread". On chain: every one of **71 requests** to the Base PositionManager from 2026-11-13 20:20 to 2026-11-20 20:20 UTC (47 opens: 39 executed, 8 cancelled; 24 closes, all executed) was a two-leg spread (optionTokenId strategy 5) — not one single leg. So a single-option Callput quote (mark ± risk premium, row 40) is not a fill: every Callput quote carries `spread_only` (NON_EXECUTABLE) — no Callput pair is an opportunity. Row 31 (open-sell of a single option) and row 40's single-leg formula describe the protocol, not the product. Spread fills land near the net of the two legs' feed marks (e.g. QQQ 18DEC26 630/670C filled 14.29 all-in vs marks 19.596 − 5.248 = 14.35 in a feed read 17 min later) — a spread pricing model needs simultaneous feed captures. Request latency over the week: 2–13 s; size decimals BTC 8, others 18 (observed) | `shared/src/signal.ts` NON_EXECUTABLE_FLAGS, `adapters/callput.ts`, `adapters/callputEvents.ts`, `scripts/callput-fills.ts`, `test/callput.test.ts`, `test/signals.test.ts`, `test/callput-events.test.ts` | spreads-only **DOCS-CONFIRMED** + **VERIFIED-LIVE** (71/71 requests) / spread pricing **UNVERIFIED** | docs.callput.app/traders/instruments-strategies-and-collateral (read 2026-11-20); `npm run callput:fills -w server` (HOURS=168) 2026-11-20 20:20 UTC |
| 88 | Callput spread mechanics from two weeks of Base fills (2026-11-07..21, `npm run callput:fills -w server`, HOURS=336): 96 opens (78 executed: 71 debit, 7 credit; 18 cancelled), 57 closes. **Credit (sell) spreads** = bear call / bull put, read from the strikes (`isCreditSpread`): the account deposits **width × size plus a small fee** (0.16–0.64 USDC per unit: e.g. 100.6364 per unit on a 100-wide ETH put spread, 200.5256 on a 200-wide call spread) and is **paid the credit in the execution transaction** (USDC PositionManager → account); one transaction can close one spread and open another, so a close's payout in the same transaction is netted out (`creditRawIn`, 2026-11-15 0xfbd5…). **Cancellations by request size:** <$10 1/17, $10–100 3/20, $100–500 4/33, $500–1k 0/5, **$1k–5k 10/21** — the keeper cancels about half of $1k+ requests (a vault size limit, not measured directly). Spread pricing vs the feed is what the recorder (`callputRecorder.ts`, in the server, `CALLPUT_RECORDER` default on when Callput is a venue) measures from now on: it polls the PositionManager (public Base RPC `CALLPUT_RPC_URL`, ~15 s), snapshots the feed's leg quotes when a request appears, and stores request/outcome/latency/size/USDC/credit plus the leg-sum prediction (bought legs mark·(1+rpBuy), sold −mark·(1−rpSell)) in `DATA_DIR/callput-fills.jsonl`; `/api/callput-fills` returns them with a summary that counts only snapshots within 60 s of the request. Weekend feed: stock risk premia ≈ 20% (2026-11-21) — compare like with like | `server/src/callputRecorder.ts`, `adapters/callputEvents.ts` (`isCreditSpread`, `creditRawIn`), `api/server.ts` `/api/callput-fills`, `config.ts` `CALLPUT_RECORDER*`/`CALLPUT_RPC_URL`, `index.ts`, `scripts/callput-fills.ts`, `test/callput-recorder.test.ts`, `test/callput-events.test.ts` | credit mechanics + cancel rates **VERIFIED-LIVE** (7 credit fills, 96 opens) / spread pricing formula **UNVERIFIED** (recording) | Base PositionManager logs + receipts via public RPC, 2026-11-21 ~20:00 UTC |
| 89 | **Callput settlement prices** (SETTLE_PRICE_FEED 0xfd1C…c3c6 events: topics asset, expiry s; data word 0 = price × 1e30), posted ~145 s after an 08:00 UTC crypto expiry and ~154 s after a 17:00 UTC stock expiry — **every day, weekends included**. Against Deribit's delivery price (its 30-min TWAP) for the same 08:00 expiries over 14 days: **BTC +6.5 bps mean, RMS 6.8, max 9.6; ETH +6.1 / 6.5 / 10.4** — Callput settles a few bps above Deribit, consistently, so its crypto settlement is a time-averaged price on a slightly different index, not a single print (row 30's window question: consistent with ~30 min). Stock assets print by address; matched to feed spots, `0x9525…981e` is SNDK, which settled 799.22 → 645.43 → 80.59 on 19 → 20 → 21 Nov (feed spot 80.56) — a ~10× jump, split or bad print, unexplained (no Olive market) | `scripts/callput-settlements.ts` | **VERIFIED-LIVE** (14 BTC + 14 ETH expiries) | `npm run callput:settlements -w server` 2026-11-21 ~20:00 UTC; Deribit `get_delivery_prices` |
| 90 | **Olive stock (xStock) options can expire at 17:00 UTC**, the same moment as Callput's stock expiries (row 87; Hypercall's are 21:00 UTC, row 80) — the owner saw the 17:00 UTC expiry offered in Olive's open-option UI on 2026-11-21, consistent with the docs' expiry rule (any time more than one day and less than one year out, rows 6, 81) and with xStock tokens trading around the clock on chain. So the app's Olive legs synthesized at a stock row's 17:00 UTC expiry are openable contracts, and an Olive × Callput stock pair settles at one moment, not 9 h apart. A 17:00 UTC weekday settlement falls inside the NYSE session (12:00 ET; 27 Nov 2026 is a 13:00 ET early close), so both legs settle on live prices; `wrapper_basis` (row 63: xStock vs the stock/synthetic) stays headline-blocking — unmeasured, smallest mid-session | `shared/src/venueSpecs.ts` olive (no change), stock rows from `matching/engine.ts` (Olive synthesized at the row expiry) | **DOCS-CONFIRMED** + owner-observed in the Olive UI (2026-11-21) / no 17:00 fill yet | docs open-option (rows 6, 81); owner's report 2026-11-21 |
| 91 | **Aevo** options venue (`VENUES` += aevo). Public REST, no key: `GET /markets?asset=X&instrument_type=OPTION` (expiry list, ns; cached 10 min), `GET /options-chain?asset=X&expiry=<ns>` (per strike: ticker bid/ask price USD per 1 coin + volume in coin + iv; mark_price USD; iv fraction; empty side = "0"), `GET /index?asset=X` (spot index). Options on **BTC, ETH, SOL, HYPE** only (live 2026-11-22: 1,034 / 834 / 522 / 444 instruments, 380 / 394 / 130 / 194 two-sided; near-ATM BTC quoted 1.6 BTC a side ~6 vol pts wide — one maker). Fees (docs options-fees): taker 0.05% of index notional capped at 12.5% of premium; settlement 0.015% of notional capped at 12.5% of payout on Friday expiries only — charged on every expiry (no weekday in the fee context, conservative). Settlement (docs BTC/ETH option specs): 08:00 UTC, cash in USDC on the Aevo index (mean of CEX spot after median/outlier filtering). **Not documented:** settlement averaging window (single print assumed — the largest basis estimate), pre-expiry halt (30 min assumed), SOL/HYPE specs, numeric rate limits (per IP; reads spaced 250 ms). The docs restrict only the $AEVO token distribution by US residents, not trading | `adapters/aevo.ts`, `shared/src/venueSpecs.ts` aevo, `signals/fees.ts` aevo, `config.ts` `AEVO_BASE_URL`/`EXTRA_VENUES`, `index.ts`, `scripts/handcheck-books.ts` `aevoRaw`, `test/aevo.test.ts`, `test/fixtures/aevo-btc.json` | endpoints + units **VERIFIED-LIVE** / fees + settlement time/asset **DOCS-CONFIRMED** / window + cutoff **DOCUMENTED-ASSUMPTION** | api.aevo.xyz 2026-11-22 ~03:20 UTC; aevo.xyz/docs options-fees, btc-options, eth-options, index-price, rate-limits |
| 92 | **OKX USD-margined option families** `{U}-USD_UM`: **SOL-USD_UM, HYPE-USD_UM, XAU-USD_UM** (gold), read with the same four endpoints as the coin-margined families (instruments, tickers, opt-summary, mark-price) + `index-tickers?instId={U}-USD`. Prices are **USD per 1 coin** (no × index); contract = ctVal 1 × ctMult (SOL 0.1, HYPE 0.1, XAU 0.01 oz); expiries 08:00 UTC; `settleCcy` USD — treated as USDT in `VENUE_SPECS.okx.settlementAsset` (assumption: the stablecoin isn't named). Live 2026-11-22: SOL 174 instruments / 92 two-sided (e.g. 70-C 1.91/2.49 × 500 SOL), HYPE 152 / 99, XAU 166 / 88 — the XAU family maps to the app's **XAUT** row and every quote carries `wrapper_basis` (OKX's XAU spot index ≠ the XAUT token). The fee model is the coin-margined one (0.03% taker capped 7%, row 55) — assumed for the _UM families too. **OKX Simple Options** (okx.com/simple-option) is a separate product on 12 xStocks (xSPY xNVDA xSNDK xMU xTSLA xCRCL xQQQ xMSTR xNBIS xSPCX xGOOGL xINTC), buy and sell per its UI, read from undocumented public endpoints `/priapi/v1/sfp/simple-option/supportedInstFamily` and `/products?instFamily=XTSLA-USDT`; on Sunday 2026-11-22 every product list was empty, so it is **not integrated** until a weekday response is captured (its xStocks may be the same tokens as Olive's — no wrapper gap if so) | `adapters/okx.ts` `OKX_FAMILIES`, `shared/src/venueSpecs.ts` okx, `scripts/handcheck-books.ts` `okxRaw`, `test/okx.test.ts`, `test/fixtures/okx-sol-um.json` | _UM families **VERIFIED-LIVE** / USD→USDT + fee model **DOCUMENTED-ASSUMPTION** / Simple Options **OBSERVED** (not integrated) | okx.com API v5 2026-11-22 ~03:20 UTC; okx.com/simple-option/xspy-usdt page + network requests |
| 93 | **Derive lists options on more Olive markets** (`public/get_all_instruments`, 2026-11-22): **ANT** 22 (Olive **ANTX**, via `OLIVE_SYMBOL_MAP` ANT→ANTX → `wrapper_basis`; Hypercall's `/markets` lists ANT too), **VVV** 96, **PUMP** 150 (no other hedge venue anywhere), **ADA** 120, **XRP** 182, **HYPE** 548 (+ NVDA, XAUT already used). They join `.env.example` `UNDERLYINGS` (the box reads its own `.env`) and the Olive pool watcher's hedge map (`OLIVE_HEDGES`: VVV, PUMP, ANTX added; Derive on ADA/NVDAX/PAXG, OKX on SOL/HYPE/PAXG, Aevo on BTC/ETH/SOL/HYPE). Derive's **US500 / US100** index options are not mapped to SPYX/QQQX: an index is not the ETF (ratio + dividend drift on top of the wrapper gap). Olive pool capacity on all six markets was $0–10 at 2026-11-21 21:30 UTC. **Panoptic** is not integrated: its options are perpetual (streaming premium, no expiry), so their payoff never converges with a dated Olive option — not a hedge leg under this app's held-to-expiry model | `config.ts` `DEFAULT_OLIVE_SYMBOL_MAP`, `olivePools.ts` `OLIVE_HEDGES`, `.env.example` `UNDERLYINGS`/`VENUES` | listings **VERIFIED-LIVE** / ANT↔ANTX basis **UNVERIFIED** | api.derive.xyz v3 `public/get_all_currencies` + `get_all_instruments` 2026-11-22; `/api/olive-pools` 2026-11-21 21:30 UTC |
| 94 | **Wrapper token vs the ETF vs the index** (2026-10-22..11-21; Yahoo hourly bars for SPY/QQQ/^GSPC/^NDX, CoinGecko hourly sp500-xstock / nasdaq-xstock — Pyth history needs a key): during the NYSE session **S&P 500 / SPY = 10.029** (hourly sd 6.6 bps, 10.033 → 10.022 over the month) and **Nasdaq-100 / QQQ = 41.104** (sd 7.0 bps) — tight and slow (dividends/fees); **SPYX / SPY = 1.0069** (sd 46 bps, max gap 2.8%; near the 21:00 UTC close sd 27 bps) and **QQQX / QQQ = 1.0034** (sd 65 bps, max 3.8%; close sd 43 bps) — a token is worth slightly more than one share (dividends reinvested, plus premium). Weekends: tokens and Derive's US500/US100 keep printing; over four weekends SPY/QQQ gapped −2.3%…+2.8% at Monday's open while the tokens' Sunday prices moved −0.7%…+0.65% (token Sunday vs ETF Monday open 0.6–2.8% apart); on Sun 2026-11-22 ~07:30 UTC Olive's SPYX oracle was 701.57 (+1.0% vs SPY's Friday close in SPY terms), QQQX 622.66 (+2.0%). **App consequence (fixed here):** a wrapper row's Olive leg was quoted at the hedge's strike number on the token — the token option sat ~0.7% (SPY) / 0.3% (QQQ) further from the money than the hedge, skewing the dollar edge (puts looked cheaper on Olive). Now the Olive leg is quoted at **K·r** on the token, r = Olive token spot / hedge spot (first non-Olive venue index price) this cycle, rounded to the cent (the strike to enter on Olive, in the instrument id), and priced per hedge unit (÷ r; Black-Scholes is homogeneous, so this is Olive's model at the hedge's spot and strike); r outside 0.95–1.05 → no Olive leg (`wrapper_ratio_out_of_band`). Olive capacity stays in token units (calls understate ETF-equivalent capacity by r — conservative). `wrapper_basis` stays headline-blocking | `server/src/scheduler.ts` `wrapperAmmQuote`/`wrapperHedgeSpot`, `adapters/olive/index.ts` `AmmQuoteResult`, `test/wrapper-strike.test.ts` | ratios **VERIFIED-LIVE** (one month, public aggregates) / token basis **UNVERIFIED** at Olive's own oracle (no history access) | Yahoo chart API 1h/1mo, CoinGecko market_chart 30d, `/api/olive-pools`, Derive `public/get_ticker` 2026-11-22 |
| 95 | **Derive settlement by product** (docs settlement.md, rwa-assets.md, supported-products.md, trading-fees.md; read 2026-11-22): crypto (BTC/ETH/HYPE …) expire **08:00 UTC** on Derive's 30-min TWAP of spot; **US500 / US100 expire 15:00 CT (16:00 ET)** and settle to the **30-second VWAP (14:59:30–15:00 CT) of the assigned S&P 500 / Nasdaq-100 future** (preliminary daily settlement) — the cash indices are for display, risk and perp marking only; **NVDA** 15:00 CT on a 2-min TWAP of NVDA spot; **WTI** 13:30 CT on a 2-min VWAP of the assigned future. All European, cash-settled in USDC; RWA markets run 23/5 (Sun 17:00 ET → Fri 16:00 ET, daily break 16:00–17:00 ET), forward basis and vol surfaces frozen while closed; no expiries on weekends, US holidays or early-close days; no pre-expiry halt documented; oracle inputs from Block Scholes. Option fees: taker $0.50 + min(0.03% notional, 12.5% premium) (unchanged). `VENUE_SPECS.derive.settlementWindowHours` is now per underlying (0.5 h crypto, 2 min NVDA/WTI, 30 s US500/US100) — the settlement-basis estimate for a Derive NVDA leg was using 30 min. Derive's displayed US500 index read **7,010** on Sun 2026-11-22 vs the S&P 500's Friday close 6,910.39 — consistent with a futures-based level, not the cash index. **ANT and XAUT** settlement is not documented. US500/US100 stay unmapped to SPYX/QQQX: the hedge would be the future (carry to the future's expiry) on top of the token gap (row 94) | `shared/src/venueSpecs.ts` derive + `settlementWindowHours()`, `signals/engine.ts`, `test/venue-settlement.test.ts` | **DOCS-CONFIRMED** (ANT/XAUT undocumented) | docs.derive.xyz settlement.md, rwa-assets.md, oracles.md, supported-products.md, trading-fees.md (2026-11-22) |
| 96 | **Paradex TradFi options + rows keyed by expiry time.** Paradex lists dated options on equities (META 782, NVDA 704, SPCX 1,088, MU 518, MSTR 378 on 2026-11-22), XAU gold (972), US500 (690), US100 (914) and CL oil (604). Docs (dated-options/expiries-and-listing, overview, tradfi-markets, per-product pages): **TradFi options expire 16:00 UTC** (crypto 08:00); European, cash in USDC on a **30-min TWAP of the Paradex spot oracle** — a weighted median of Pyth, Stork and exchange perps (META/MSTR: Pyth, Stork, Binance, Bybit, Hyperliquid, OKX, Lighter; plus a closing price and an internal mark EMA in closing hours); equities trade 24/5 (Sun 20:00 → Fri 20:00 ET), US500/XAU/CL 23/5; no pre-expiry halt documented (30 min kept). The adapter now reads META NVDA SPCX MU MSTR (MSTR → Olive **MSTRX**, `OLIVE_SYMBOL_MAP`; also in `STOCK_UNDERLYINGS`) and XAU for the app's XAUT row (`wrapper_basis`); US500/US100/CL stay unmapped. Books were empty on the Sunday capture (closing hours); marks and underlying prices live. **Row keys:** every listed venue is an anchor, and the grid keyed rows by date only, so same-day contracts with different expiry times (Paradex 16:00, Callput 17:00, Hypercall/Derive 21:00 UTC) were merged into one row with legs hours apart (the matcher rounds offsets to whole days). Contracts not expiring at 08:00 UTC now key rows with their time (`META-20261127T16-600-P`); crypto keys are unchanged; the dashboard label shows the time | `adapters/paradex.ts` `PARADEX_BASES`, `matching/engine.ts` `pairKeyOf`/`expiryTag`, `web/src/format.ts` `pairLabel`, `config.ts`, `olivePools.ts`, `test/paradex.test.ts`, `test/matching.test.ts`, `test/scheduler.test.ts`, `test/fixtures/paradex-tradfi.json` | listings + 16:00 expiry **VERIFIED-LIVE** / settlement + hours **DOCS-CONFIRMED** / weekday books **UNVERIFIED** (weekend capture) | api.prod.paradex.trade /v1/markets + summary 2026-11-22; docs.paradex.trade dated-options, tradfi-markets, instruments-guide (2026-11-22) |
| 97 | **More Coincall / Gate assets matched to Olive markets** (Coincall `/open/public/config/v1` lists 24 option bases; the adapter already reads any underlying): live 2026-11-22 Coincall DOGE 190 instruments (15 two-sided), AAVE 184 (68), WLFI 156 (24), BNB 438 (87), TRUMP 130 (24), XAG silver 394 (114); LTC and TRX empty on Coincall; Gate DOGE 208, LTC 246, BNB 244, ADA 226. **DOGE, LTC, AAVE, WLFI, BNB, TRUMP** join `.env.example` `UNDERLYINGS` (Olive capacity then: DOGE puts $397, TRUMP calls $127, the rest $0–11); WLFI joins the pool watcher's hedge map. **Silver is not mapped:** Olive's SLVON read 37.74 vs Coincall's XAG 41.68 (ratio 0.906 — an SLV-style trust share, not one ounce), outside the wrapper ratio band (0.95–1.05); mapping it needs a measured, stable expected ratio, not one snapshot | `.env.example` `UNDERLYINGS`, `olivePools.ts` `OLIVE_HEDGES` | listings **VERIFIED-LIVE** / SLVON ratio **OBSERVED** (one snapshot) | Coincall + Gate adapters live 2026-11-22; `/api/olive-pools` 2026-11-22 |
| 98 | **Cycle time: Derive's per-expiry ticker reads were serialized per underlying.** On 2026-11-23 with 26 underlyings the box's cycles ran 100–116 s (`cycle_stale_*`), every listed venue read `stale` (health window 90 s) and quotes passed the 60-s staleness limit before their rows were evaluated — **0 clean opportunities**. Timed from a workstation for all 26 underlyings at once: Deribit 0.4 s, Callput 2.0, Hypercall 4.7, OKX 8.3, Paradex 11.5, Coincall 13.6, Aevo 16.6, Gate 18.8 — **Derive 94 s for 86 calls**, because `processUnderlying` awaited each expiry's `public/get_tickers` in turn while all underlyings shared Derive's limiter (24 / 5 s, under the documented 25 / 5 s, §1), so ETH/HYPE (most expiries) finished last. Derive was also slow itself that day (`get_all_instruments` 5–23 s, `get_tickers` ~1.3 s; instruments are cached 1 h). Expiries are now read in parallel per underlying — the shared limiter still paces Derive, so the Derive share of a cycle is ≈ calls ÷ 4.8/s instead of the sum of every call's latency | `server/src/scheduler.ts` `processUnderlying` | **VERIFIED-LIVE** (box health + workstation timing 2026-11-23) | `/api/health` `cycle_stale_116s`; per-venue timing script 2026-11-23 ~15:00 UTC |
| 99 | **Olive demand surface: purchases pay a volatility markup that their own size pushes up** (live since **2026-11-25 ~08:14 UTC**, `SetDemandSurface` via the Squads multisig on all 72 pools; grid strength 1, date strength 0.5, grid half-life 90 d). Each pool has a `DemandSurface` account (PDA `["demand_surface", pool]`, 7,456 bytes, bytemuck: header, `calls` and `puts` `DemandSide` of 3,680 bytes each — strengths, depth record, half-life, fade index, reserves and telemetry, 78 grid pushes (6 tenors × 13 strikes), 367 day slots, `date_today`). Olive publishes no on-chain IDL; its web app bundles the documented Anchor IDL and the client pricing code, which the app ports. A buy with premium budget B: the flat quote (oracle vol, order rate from the window B/p(r₀) — row 78's option window rule) gives p; the order's point is placed at z = ln(K/S)/(σ√τ) on −3…+3 step 0.5 and tenor log-interpolated across 1/7/30/90/180/365 d; **depth = held USD on the side ((owned − escrow) coin × spot for calls, USDC for puts) × the ATM 30-day call price per $1 at the oracle vol** (≈6–8% of held); markup m = (√(g/D)·Σwᵢ(K·pushes)ᵢ + √(e/D)·dateField)/(days/30)^¼ with K = exp(−((1.5Δtenor)² + Δstrike²)/2), day kernel max(0, 1 − |ln n₁ − ln n₂|); the climb v solves v² + 2(m₀ + ρ)v = 2B·climb/s (ρ = price ÷ price slope per unit markup); the push costs its overlap with what stands + ½ pushᵀK·push, and **contracts = (B − push) / p**. The pricing vol is σ_oracle·(1 + m). The push is held in reserve: refunded (up to what is held) on sell-back, **kept by the pool at expiry/exercise** — for a hedged pair held to expiry it is a pure cost. No cap on size or markup (removed 2026-11-24). Measured: BTC 5YJufe7Zfj (2026-11-26, $400 for the Mar-26 86k call): markup 0 → 27.81%, paid $398.71 = 0.040848 × $8,743.0 (oracle vol 55.27% at the 119.8% order rate) + $41.57 push (grid $22.37 + date $19.20). At 2026-11-28 18:35 depth, an ATM 30-day buy paid over flat: BTC calls +12% at $100 / +45% at $500, SOL calls +9% / +36%, ETH calls +36% / +114%, BTC puts +99% at $100 (put sides hold $1–$600). The market file's `pricingVolatilityE6` does not include the markup. Open: the app's order rate (row 78) misses two of these fills (JUP 15117 bp on chain vs 14724–16094 bp modelled) — Olive's client prices the fixed-rate premium from the `fixedRateWheel`, not the aggregate state | `shared/src/math/oliveSurface.ts`; `shared/src/math/olive.ts` `expectedFillVwap` (`surface`); `server/src/adapters/olive/onchain.ts` `decodeDemandSurface`; `server/src/adapters/olive/index.ts` (quote at σ·(1 + m₀), `demand_surface_unknown`); `server/src/signals/olive.ts`; `handcheck.ts` | **VERIFIED-LIVE** (8/8 surface-pushing opens 2026-11-25 → 11-26 replayed: markup within 0.07%, push and contracts within 0.2%; depth vs the account's `depth_usd` within 0.04%) | `OptionDemandSurfaceChanged` + `OptionPositionOpened` events of the 8 opens; BTC surface account `GqNXpu…` (fixture, slot 475052190); Olive web bundle (IDL + client module `4968`) fetched 2026-11-28 |
| 101 | **Hypercall maker quotes are usually fair; maker alerts need a multiple over clean routes.** Polled `options-summary?currency=BTC&include_rfq_provider_quotes=true` every 3 s for 4 min (2026-12-03 ~12:30 UTC): **one maker wallet on all 653 BTC options**, re-quoting every ~3.1 s (p90 5.1 s, `updated_at`), each price moving with spot (a bid price survives 3 s median, 6 s p90); about one poll in seven the endpoint returned only 22 of ~630 quotes and the next had them back (a feed artifact, not withdrawals). Prices were in line with the books: BTC-20261205-51000-C maker bid $2,480.62 vs OKX $2,474.78, Coincall $2,470, Deribit $2,396.55, Hypercall model $2,532.91, while Olive quoted $1,582 (62% vol vs ~130% market). The box's large Olive→Hypercall rows (~$800/ctr) were Olive being cheap, payable through OKX/Coincall for about the same ($856–880/ctr). So the maker lane also requires the maker route's net per contract ≥ `MAKER_ALERT_MIN_CLEAN_MULTIPLE` (2) × the best route on the contract with no headline-blocking flag, or no profitable clean route at all (the 2026-11-20 46000-P, row 82). Live check 2026-12-03: 1 maker hit, BTC-20261211-48000-C Olive→Hypercall $615.70/ctr vs Olive→OKX $740.65 → 0.83×, dropped | `server/src/alerts.ts` `findMakerQuoteHits` (`cleanRoute`, `cleanMultiple`), `config.ts` `makerAlertMinCleanMultiple`, `/api/maker-hits` | **VERIFIED-LIVE** (4-min poll + box rows 2026-12-03) | raw options-summary polls; box `/api/pair` BTC-20261205-51000-C 12:21 UTC |
| 102 | **ANT on Hypercall vs Derive: same underlying and expiry, a standing price gap.** Anthropic listed on Nasdaq as ANT on 2026-11-19. Both venues list ANT options expiring **21:00 UTC (16:00 ET)** on shared dates (Dec-11, Dec-18). Hypercall's ANT index equals Hyperliquid's `xyz:ANT` `oraclePx` exactly (124.19 = 124.19; 125.16–125.19 three times, 2026-12-05); Derive's index ran 0.1% above (Block Scholes feed). Derive settled ANT on 2026-12-04 at 125.5107: Nasdaq ANT closing averages were 126.00 (1 min), 125.85 (2), 125.41 (5), 122.43 (30) — a short closing average, consistent with Derive's NVDA rule; Hypercall's docs settle stocks on a 30-min robust average of the `xyz` oracle but do not list ANT, and its API publishes no settlement prices. Hypercall's ANT maker bid above Derive's asks on 24–27 strikes throughout 2026-12-05 00:05–08:45 UTC (every 10-s poll over 3 min held all 24); Dec-18 edges $3–5.60/contract at ~78–80 contracts each (Derive top size), ≈ $2.7–4.2k gross per snapshot. Matched Hypercall-sell / Derive-buy fills (same instrument, ≤ 3 min) begin 2026-12-03 03:47 UTC (edges $0.4–1.2), $3–4 on Dec-4 evening. Derive RFQs: ≤ 5 legs (UI), ≥ 100 × `minimum_amount` (100 ANT contracts) per leg. Hypercall RFQ: multi-leg packages, package bid = sum of leg bids. The maker lane's $5/contract minimum blocked every ANT cross (options ~$2–15) → `MAKER_ALERT_MIN_NET_PCT` (10% of the price paid) as an alternative minimum | `server/src/alerts.ts` (`makerAlertMinNetPct`, `netPctOfEntry`), `config.ts` | **VERIFIED-LIVE** (index/expiry/quotes 2026-12-05; settlement inferred from one print) | Hypercall `/options-summary`, `/markets`, `/trades`; Derive v3 `get_all_instruments`, `get_tickers`, `get_trade_history`, `get_option_settlement_prices`; Hyperliquid `metaAndAssetCtxs`/candles; Nasdaq 1-min bars |
| 103 | **Hypercall's contracts are operator-controlled (Mainnet Alpha).** Docs (contracts, architecture, governance, security; updated 2026-12-04): Exchange and Option Registry are upgradeable proxies; Account and Option Token are beacon proxies ("one upgrade of the Account Beacon changes every Account at once"); a Timelock owns those upgrade paths with a 30-s minimum delay; an Admin Safe holds the Exchange admin/governor roles (can replace the RSM signer, move Exchange USDC via `rescueUsdcToEvm`, grant roles without the timelock) and owns the Factory; the sequencer and RSM signer are operator keys; source code "after audit completion"; no audit published; governed by Synapse DAO. On chain (HyperEVM, block 53,130,154, 2026-12-06): Timelock `getMinDelay` 30; Admin Safe 2-of-3, all three owners plain EOAs, nonce 72, Safe 1.4.1, proposer + executor on the Timelock; both ProxyAdmins (0xab78…5eb9 Exchange, 0x0189…feb7 Registry) owned by the Timelock; beacons owned by the Timelock; Factory owned by the Safe; sequencer a single EOA (2,680 txs); **Exchange implementation 0x5d55…d02b and Account implementation 0x371d…334f differ from the docs' addresses** (upgraded after the docs). USDC held: Exchange 42.09, Admin Safe 1,158.05 (user collateral sits in per-user accounts). The contract watcher reads these values every `CONTRACT_WATCH_MS` and alerts on any change | `server/src/contractWatch.ts` (`HYPERCALL_CONTRACTS`, `hypercallChecks`), `/api/contract-watch` | **VERIFIED-LIVE** (on-chain reads 2026-12-06) + DOCS-CONFIRMED (roles, upgrade paths) | docs.hypercall.xyz/docs/contracts, /introduction/architecture, /governance, /security; HyperEVM RPC eth_getStorageAt (EIP-1967 slots) and eth_call (owner, implementation, getMinDelay, getThreshold, getOwners, nonce) |

| Date | Route / check | Result |
|---|---|---|
| 2026-09-27 | Derive v3 methods listed above | All verified live (see §1) |
| 2026-09-27 | Derive v3 books zeroed; legacy populated | Observed, ETH options |
| 2026-09-27 | Derive numerics arrive as **strings**; `get_latest_signed_feeds` nests `vol_data.{CCY}.{expirySec}.vol_data.SVI_*`; SVI normalized by `SVI_refTau` (IV=√(w/refTau)) — accuracy vs quoted IVs later measured, see the 2026-09-28 rows | Encoded in DeriveAdapter |
| 2026-09-27 | Olive `/api/v1/health`, `/status` | OK; full deployment manifest in payload (Mongo/Redis/Helius/Stork; `keeperAutoStart: false`) |
| 2026-09-27 | Olive `/api/v1/pools` | Route OK, data empty (indexer cold start) |
| 2026-09-27 | Olive `/api/v1/options/chain` | **Not a market route** — matches a wildcard `:user` param (validation error names field `user`, value `chain`); other candidate routes 404 |
| 2026-09-27 | Olive program + all 7 pools + IDL PDA | Pools verified live (350 B); IDL account absent |
| 2026-09-27 | Olive vol-oracle accounts (all 14 custodies) | Layout decoded (see §2c); **keeper inactive** — timestamps 11–209 h stale; SOL underlying oracle closed |
| 2026-09-27 | Pyth Hermes / api.pyth.network from build machine | Unreachable (DNS / 401); fallbacks wired |
| 2026-09-27 | Olive frontend discovered live despite cold indexer: UI shows live vol (SOL ≈ 69%), oracle px, rates (15.07%/2.00%), quotes + greeks via socket.io + Helius reads | Verified by watching values tick |
| 2026-09-27 | **Pricing accuracy verified vs Olive production**: SOL 120.17C — our BS reproduces delta 0.6266 (theirs 0.6265), gamma/vega/PITM to 4th dp, price within $0.019 (display rounding). Convention `F=S·e^(rL·T)`, df≈1, expiry 08:00 UTC | Encoded in synth pricer + this doc |
| 2026-09-27 | **Pricing accuracy verified vs Derive production**: 57 live SOL options — our BS at their IV/forward/df vs their marks: RMS $0.089, within their 0.1 mark tick rounding | `npm run verify:pricing -w server` |
| 2026-09-27 | `/api/v1/oracle/stork-fast-pair?poolName=X/USDC` works for all pools (signed Stork packets) | Route documented §2d-bis |
| 2026-09-28 | **Strike bounds: docs' ±1σ rule NOT enforced in live deployment** — their UI quotes strikes from deep OTM to 2.5× spot (300P on SOL ≈ $118 spot priced at pure intrinsic, no error). Default switched to unbounded (`OLIVE_STRIKE_BOUND_SIGMAS=0`) | Probe via UI strike input — **CONCLUSION WRONG, see the 2026-09-29 correction** |
| 2026-09-28 | **Per-custody pool capacity decoded** (market file `rawOnChainPoolSnapshot`): SOL pool free = 23.7 SOL + $1,296 USDC vs total AUM $4,839 — their UI rejects a 22.8-put order ($2,739 collateral) with "exceeds available liquidity for USDC" while total AUM would suggest headroom. "Available Liquidity" card = freeUnderlying×spot + freeUSDC | Wired into sizing; see §2d-ter |
| 2026-09-28 | **Pricing convention re-verified live vs their production UI** (browser session): SOL-05OCT26-120C $3.8317 / δ 0.4740 and 120P $5.1951 / δ −0.5306 — our BS (`F=S·e^(rL·T)` calls, `F=S·e^(−rS·T)` puts, df=1, expiry 08:00 UTC per TV symbol 1791187200000) reproduces call δ exactly, prices within $0.012/$0.003; no AMM spread on top of model premium; put locks exactly K USDC each | Encoded in synth pricer + this doc |
| 2026-09-28 | **SVI feed vs per-strike quoted IVs measured** (187 SOL options, 4 expiries): near-money ~1 vol pt, full-chain RMS 2.8–17.9 vpts by expiry, worst near-dated deep wings (20261002 RMS 17.98, max 61 pts); earlier "reproduces quote IVs" claim corrected — SVI is chart-overlay only, signals use quoted IVs | See §1 SVI surface |
| 2026-09-28 | **Derive deep-wing mark/IV inconsistency observed**: SOL-20261225-500-P mark vs BS-at-their-IV off $1.98 on a $377 mark (other 20261225 wings $0.4–1.4); standard expiries RMS $0.05–0.09. Inverting their marks gives IVs up to 166 vpts off their quoted IV on far-OTM rows (tick-rounded marks) | App flags via `iv_mark_inconsistent` |
| 2026-09-28 | **Independent review verification**: our BS at Derive's IV/fwd/df reproduces 187 live marks (RMS $0.05–0.09 per expiry); Olive synth premiums match market-file-input recomputation across 39 near-money pairs on all 4 assets; venue spot basis (Derive index vs Stork) ≤ 0.08% | Review session, scripts not retained |
| 2026-09-28 | **Long-tenor pricing convention DECODED (269d UI quotes)**: SOL 25Jun2027 120C $32.4057 / δ 0.6837 and 120P $28.3989 — call fits classic BS(rL) to $0.002 (df=e^(−rL·T); flat df overstates 11.8% at 269d), put fits strike-accretion df=e^(+rS·T) to $0.008. Re-reads the 7d snapshot 8× better (Δ$0.019 → $0.002). Expiry picker: presets match Derive's calendar + Custom Date calendar; TV symbol 1813910400000 = 2027-06-25T08:00Z | Encoded in synth pricer + verify-pricing + synth.test.ts |
| 2026-09-28 | **Live pricing rates decoded (borrowRateCurve)**: per-custody utilization→bps curves in the market file; "Fixed Rate (L/S)" = curve at locked/owned utilization. SOL 15.02%/2.00% (UI 15.04/2.00), BTC **42.15% short** at 88% USDC utilization (2% pin was wrong), ZEC 30.06%. Wired as live rates with `.env` pins as fallback (`rates_live` caveat) | Encoded in marketFile parse + adapter + handcheck |
| 2026-09-29 | **CORRECTION — the ±1σ strike band IS enforced by the live UI**: a Dec-25 ZEC attempt at strike 2800 was rejected ("Strike must stay within expected move. Pick between $727.74 and $2,563.15"); reverse-engineering with same-instant market-file inputs gives implied n = **1.000** from the upper bound under the documented `K_L=S·e^(−rS·T−σ√T)`, `K_U=S·e^(rL·T+σ√T)` (docs.olive.exchange/options/open-option, n=m=1; tenor 1-365d). The 2026-09-28 "not enforced" probe was wrong (likely a long-tenor band wide enough to contain the probe strike). Default restored to `OLIVE_STRIKE_BOUND_SIGMAS=1`; out-of-band rows are unmatched, not priced. Also confirmed from a live fill: order quantity quantum = 1e-6; fee base = ORACLE SPOT notional (`min(2.5bps × qty × S, 10% × premium)`, docs option-fees) | Encoded in config default + olive.test.ts + handcheck executability |
| 2026-09-30 | **Marginal-fill pricing added (upgrades the `execution_moves_rate` warning to a number)**: the full borrow-curve nodes are now parsed from the market file and the expected average entry for a max-size fill is integrated along the utilization curve (AMM repricing convention verified in #1/#2/#4). Fields `expectedEntryUsdc`/`expectedTotalNetUsdc`; the KPI Σ headlines min(quoted, expected) per clip. Also: WAL bounded (journal_size_limit + truncate-checkpoint in prune — it had grown to 199 MB), burst persistence change-gated (was ~100–160k duplicate rows/day) | Encoded in shared/math/olive.ts + signals/engine.ts + buildKpis |
| 2026-11-11 | **Olive socket.io `subscribe_ticker` gone**: handshake and `connected` ack still work; `supportedEvents` = subscribe_chat, subscribe_positions, subscribe_options, subscribe_tpsl, set_activity_scopes, realtime_frontier_repair_started, unsubscribe, ping. A ticker subscription is accepted silently; no `tickerPriceSnapshot` in 40 s (home IP and VPS). `subscribe_options {}` → `subscription_error "user must be a valid Solana address"` | Matrix row 76; health now degrades on ticker silence (`realtime_no_ticker_<n>s`) |
| | *(append new probe results here)* | |
