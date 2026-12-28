# Venue reference

One section per venue: what the app reads, units, fees, settlement and the
known gaps. Every fact here has a DATA_SOURCES.md matrix row (cited as
"row N"); when this page and DATA_SOURCES disagree, DATA_SOURCES wins and
this page is out of date.

Conventions used throughout the app: prices are converted to **USD per one
unit of the underlying**, sizes to **units of the underlying**, IV to a
fraction. A quote with no price on a side has that side `null` (never 0).

| Venue | Kind | Underlyings read | Settles | Headline? |
|---|---|---|---|---|
| Derive | order book | BTC ETH SOL ZEC HYPE XRP ADA PUMP VVV ANT NVDA XAUT US500 US100 WTI | USDC | ✓ |
| Olive | AMM, model vol | crypto + xStock wrappers + PAXG | USDC (puts) / coin (calls) | ✓ buy side only |
| Coincall | order book | BTC ETH SOL SPY QQQ HYPE XRP XAUT DOGE AAVE WLFI BNB TRUMP | USDT | ✓ |
| Hypercall | RFQ makers | BTC ETH AAPL META MSFT MU NVDA SPCX ANT LLY MSTR · SP500→US500, XYZ100→US100 | USDC | ✗ `single_maker` (maker-quote alerts only) |
| Callput | vault, keeper-filled | BTC ETH + synthetic stocks | USDC / coin | ✗ `indicative_quote`, `spread_only` |
| Deribit | order book | BTC ETH SOL | coin (BTC/ETH), USDC (SOL) | ✓ |
| OKX | order book | BTC ETH (coin-margined), SOL HYPE gold (USD-margined) | coin / USD | ✓ (gold: `wrapper_basis`) |
| Gate | order book | BTC ETH SOL (+ alts listed) | USDT | ✓ |
| Paradex | order book | BTC ETH SOL HYPE ZEC NEAR STRK (08:00) · META NVDA SPCX MU MSTR TSLA LLY ANT AAPL AMZN MSFT AMD SNDK NET NKE BB US500 US100 (21:00; New York calendar, row 112) · CL→WTI (19:30) · gold (18:30 UTC) | USDC | ✓ (CL, gold: `wrapper_basis`) |
| Aevo | order book | BTC ETH SOL HYPE | USDC | ✓ |
| Bybit, Binance | — | deferred (geo-block the US host) | — | — |

**New listings (row 104):** the listing watcher polls each venue's public option-listing endpoint —
Derive `get_all_currencies` (`option` non-null), Hypercall `/markets`, Deribit `get_instruments?currency=any&kind=option`,
OKX `public/underlying?instType=OPTION`, Gate `options/underlyings` — and alerts on symbols a venue newly lists.
Coincall (needs auth), Aevo (no options-only list) and Paradex (13.8 MB, mostly perps) are not polled.

---

## Derive (EVM / OP-stack)

- **Read:** v3 REST `public/get_all_instruments`, `public/get_tickers` per
  expiry (compact keys: `I` index, `M` mark, `b`/`a` best bid/ask,
  `option_pricing.i` IV, `.f` forward), with the legacy host merged in for
  book fields only when a whole v3 expiry has no book (rows 11–12, 113; legacy answered
  521 on 2026-12-19, so it backs off 10 min after a failure). Requests are paced at 80% of
  the live public budget from `public/getRateLimits` (100 per 5 s on 2026-12-19; docs say 25), row 114. Derive is the **anchor chain**: its listings define
  the grid that other venues are matched against.
- **Account read (row 120):** `public/get_subaccounts` (wallet → ids) and `public/margin_watch`
  (positions, fee-inclusive average prices, headroom, liquidation price) need no key; CORS admits
  derive.xyz only, so the dashboard's Positions tab reads them through the server relay.
- **Fees (row 13):** taker $0.10 per order ($0.50 until 2026-12-23) + min(0.03% × notional,
  12.5% × premium); maker min(0.01% × notional, 12.5% × premium).
- **Settlement (row 95, docs):** European, cash in USDC.
  - Crypto: 08:00 UTC, Derive's 30-min TWAP of spot.
  - **US500 / US100: 15:00 CT (16:00 ET)** on the **30-second VWAP of the
    assigned S&P 500 / Nasdaq-100 future** — the cash indices are display only.
  - NVDA: 15:00 CT, 2-min spot TWAP. The other stocks settle on the close too: 8 TSLA, GOOGL, SNDK
    and ANT prices matched the last trades, not the 30-min average (row 130). WTI: 13:30 CT, 2-min futures VWAP.
  - **US500 / US100 / WTI quotes carry `wrapper_basis` (row 105):** they're priced off the assigned
    future (US500 Dec-18 forward 7296.8 vs the 7224 index and Hypercall's ~7230), so a cross against
    a spot-settled venue (Hypercall, Paradex) is a futures-basis position, not an arbitrage.
  - Docs: RWA markets trade 23/5 (Sun 17:00 ET → Fri 16:00 ET); no weekend,
    holiday or early-close expiries. In practice NVDA options fill every day and hour,
    weekends included (row 107), so Derive stock pairs are not `market_closed` off-session.
- **ANT (Anthropic, Nasdaq since 2026-11-19; row 102):** listed ~2026-11-22, expiries 21:00 UTC
  (16:00 ET); index tracks Hyperliquid's `xyz:ANT` oracle within ~0.1% (Block Scholes feed). The
  2026-12-04 settlement (125.51) matched a 2–5-min closing average of the Nasdaq price — consistent
  with the NVDA rule. Not in Derive's docs. RFQs take up to 5 legs, no minimum stated (row 124).
- **Gaps:** ANT (inferred above) and XAUT settlement undocumented. US500/US100 are not mapped
  to SPYX/QQQX (futures carry + token gap, rows 94–95).

## Olive Exchange (Solana)

- **Read:** the public market-state file per market (spot, model vol,
  custody, rate curve, fixed-rate state) is the primary source; on-chain
  reads and the REST API are fallbacks (rows 4, 52, §2d-ter). The app
  **synthesizes** Olive quotes with Olive's own pricing.
- **Pricing (rows 1–2, 4, 10, 16, 78, 79, 99):** Black-Scholes at Olive's per-asset EWMA model
  vol × (1 + the demand-surface markup at that point — below).
  - Calls: F = S·e^(rL·T), df = e^(−rL·T). Puts: F = S·e^(−rS·T), df = e^(+rS·T).
  - Rate = per-custody borrow curve at locked / (owned − escrow), whole bps,
    floored; **quadratic above the 75% kink since 2026-11-17** (max 170%
    asset / 160% USDC) **plus** the fixed-rate premium β·U2d·t/(t+τ) (β 10000).
  - An order pays the Simpson average rate over its own lock — big orders
    move the price (`execution_moves_rate`, fill model in `signals/olive.ts`).
- **Demand surface (row 99, since 2026-11-25):** the pricing vol is
  σ_oracle × (1 + markup), and every buy also pays a "push" that raises the
  markup around its strike/expiry for everyone after it.
  - Per pool, per side (calls, puts): a 13-strike × 6-tenor grid (fades with a
    90-day half-life) plus one slot per expiry day (no fading). Account: PDA
    `["demand_surface", pool]`, read every 15 s (`decodeDemandSurface`).
  - Depth = what LPs hold on the side × the ATM 30-day call fraction (~6–8%);
    the markup after a buy ≈ 1.5 × (spent ÷ depth), smaller for long tenors.
    No cap.
  - Contracts = (budget − push) ÷ flat price. The push is refunded on
    sell-back; **at expiry it stays with the pool** — a pure cost held to expiry.
  - The app quotes Olive at the markup standing at each point (the quote's IV
    includes it, `oliveSurfaceMarkup` carries it) and the fill model adds the
    order's push. Unreadable surface → `demand_surface_unknown` (headline-blocking).
  - The market file's `pricingVolatilityE6` does **not** include the markup.
- **Fees (row 77):** min(5 bp × qty × oracle spot, 10% × premium) since
  2026-10-21; plus a Solana network fee.
- **Rules:** buy only (writing is the LPs' role → `direction_limited`);
  expiry any time between 1 day and 1 year out — **including 17:00 UTC for
  stocks** (row 90); **no opening inside 24 h of expiry** (`trading_cutoff`,
  row 81); strikes within ±1σ of spot (row 6).
- **Capacity:** each pool can only write its free collateral (calls: free
  tokens, puts: free USDC). Often tens to hundreds of dollars — the binding
  constraint on most trades. `/api/olive-pools` shows it per market.
- **Wrappers (rows 63, 94):** stock rows use Olive's xStock (SPY → SPYX …);
  gold uses PAXG for XAUT. A token is not one share (SPYX ≈ 1.0069 × SPY),
  so the Olive leg is quoted at **K × (token / ETF spot)** and priced per
  share; pairs carry `wrapper_basis`.
- **Settlement:** a keeper settles in the expiry second on Olive's oracle
  (row 15). Calls pay out in the underlying token, puts in USDC.
- **Wallet tip:** opening an option creates new Solana accounts (~0.0015–0.003
  SOL rent each). Keep ~0.02 SOL in the wallet or the transaction simulation fails.

## Coincall

- **Read:** public REST, the whole option chain per call (rows 26–27, 33–35). Only underlyings in
  `/open/public/config/v1`'s option bases are read (30-min listing cache, row 121).
- **Fees (row 34):** taker 0.03% of index notional (BTC/ETH) / 0.06% (alts), capped at
  12.5% of premium; delivery min(0.015% × index, 12.5% × intrinsic) except dailies.
- **Settles:** USDT, on a **USDT price**: BTC/ETH delivery prices a median 11.5 bps over Deribit's on 60 expiries
  (row 129; past prices at `/open/option/get-delivery-prices/v1`). 15-min pre-expiry halt (`trading_cutoff`).
- **Coverage (row 97):** reads any underlying it lists (24 bases); mapped to
  Olive: BTC ETH SOL HYPE XRP XAUT SPY QQQ DOGE AAVE WLFI BNB TRUMP. Silver
  (XAG) is not mapped — Olive's SLVON is a trust share (~0.906 oz).
- **Note:** SPY/QQQ books are often marks only or wide.
- **Index (row 110):** `underlyingPrice` is the expiry's forward, not spot (BTC +0.1% at 0.5 d, +2.7% at
  283 d on 2026-12-15) — left out of the `index_drift` check.

## Hypercall (HyperEVM)

- **Read:** `GET /options-summary?currency=X&include_rfq_provider_quotes=true`;
  the tradable quotes are market makers' RFQ quotes (`rfq_provider_quotes[]`),
  `theoretical_price` is Hypercall's own model price (rows 28–29, 82).
  `/markets` lists which underlyings exist (rows 36–37, 80).
- **Flags:** one maker per instrument → `single_maker` (informational since row 108: the owner's
  RFQ fills at size). Maker quotes far over the best other route also post on the
  **maker-quote alert lane** (row 82).
- **Fees (rows 38, 108):** 0% today (`HYPERCALL_FEE_BPS=0`); published schedule 5 bp taker + 1.5 bp
  settlement — set 6.5 when Hypercall starts charging.
- **Settles crypto on a USDT price (row 129):** Hyperliquid's BTC/ETH oracle runs ~7 bps over the USD index OKX,
  Deribit and Derive settle on (median 11.5 over 60 days). USD × USDT pairs pay that on the short leg (`indexGapUsdc`).
- **Margin (rows 83, 108):** the capital drag on a Hypercall short uses its portfolio model.
- **Account read (row 109):** `/portfolio?wallet=` is public, read-only and CORS-open; `span_margin` holds the
  requirements (IM = max(scanning, floor) + overlay, MM = 0.85·IM), `margin_summary` the headroom. The
  dashboard's account panel reads it from the browser with the owner's address kept there.
- **Expiry:** crypto 08:00 UTC; stocks 21:00 UTC. Trades stock options outside the NYSE session
  (the owner's ANT fills on a Saturday; row 107).
- **Index symbols (row 105):** the app's US500 / US100 rows read Hypercall's `SP500` / `XYZ100`
  (Hyperliquid xyz oracles; 7219.2 / 26452 vs Derive 7219.3 / 26455 and Paradex 7219.4 / 26454 on
  2026-12-09). Hypercall's WTI expires 21:00, Derive's 19:30, so they never match.
- **GOLD (row 117):** spot gold on Hyperliquid's oracle → the app's XAUT row, flagged `wrapper_basis`
  (~0.4% above the XAUT token's index on 2026-12-20).
- **Contracts (row 103):** Mainnet Alpha, operator-controlled. A 2-of-3 Safe (plain-wallet signers)
  drives a 30-second timelock that can upgrade the exchange and every user account at once; a single
  operator key sequences all trading; no audit published. Treat balances there as custodial. The
  watcher (`CONTRACT_WATCH`) alerts on any change to implementations, owners, the delay or the signers.
- **ANT (row 102):** index = Hyperliquid `xyz:ANT` `oraclePx` exactly; settlement presumably the
  stock rule (30-min robust average of that oracle) — ANT is not in the docs' equity list. The ANT
  maker prices far above Derive's books (see FINDINGS §3). The API sometimes returns a partial
  quote list (≈1 poll in 7), so a cycle can read `no_book` on a strike that is quoted.
- **Margin (row 83):** portfolio margin; IM = max(weighted scanning loss over
  17 scenarios, 1.5% × strike) + 1% × spot within 48 h; MM = 0.85 × IM.
  Resting sell orders reserve more (the unweighted worst scenario price).
  Spot input: Hyperliquid `oraclePx`; vol: Deribit IV. Settlement: trimmed
  median-of-means of `oraclePx` over the last 30 min. Liquidation: health
  check every 5 s, partial buy-back at best ask + 0.5–10% bonus, full after 20 min.

## Callput (Base)

- **Read:** the app's public feed `app.callput.app/snapshots/base/market-data.json` (mark, markIv, buy/sell
  risk premia, spot/futures indices; rows 39–41).
- **Product: spreads only** (row 87). The protocol encodes single legs, but
  Callput currently offers only call and put spreads — all 71 requests in a
  week were spreads. Every quote carries `spread_only` (non-executable).
- **Execution:** request → keeper fills in 2–13 s or cancels (full refund) if
  your minimum size can't be met (rows 85, 87). Keeper fee **0.00006 ETH per
  request**, cancelled ones included. Requests of $1k–5k were cancelled about
  half the time (row 88).
- **Sell (credit) spreads:** bear call / bull put; you deposit width × size
  (+ ~0.2–0.6/unit fee) and receive the credit in the fill transaction (row 88).
- **Fees (row 42):** open-buy 6 bp / open-sell 3 bp / settle 2 bp of notional,
  each capped at 12.5% of premium (per leg on a spread).
- **Settlement (row 89):** SETTLE_PRICE_FEED posts ~145 s after 08:00 UTC
  (crypto) and ~154 s after 17:00 UTC (stocks), every day incl. weekends.
  Crypto settles **+6 bps above Deribit's delivery price** on average (RMS < 7 bps).
- **Tooling:** `/api/callput-fills` (in-server recorder), `npm run callput:fills`,
  `npm run callput:settlements`.

## Deribit

- **Read:** public REST book summary per currency, ticker sizes for candidate
  pairs (rows 43–48). BTC/ETH from the inverse (coin) book; SOL from the
  USDC-linear book.
- **Fees (row 47):** 0.03% of underlying capped at 12.5% of premium;
  delivery 0.015% capped at 12.5% of intrinsic (none on dailies).
- **Settles:** 08:00 UTC, 30-min TWAP of the Deribit index (delivery price).
  `REFERENCE_VENUES=deribit` makes it reference-only.

## OKX

- **Read:** public v5 `instruments`, `tickers`, `opt-summary`, `mark-price`,
  `index-tickers` per family (rows 53–57, 92).
  - Coin-margined `BTC-USD`, `ETH-USD`: prices in coin → × index.
  - USD-margined `SOL-USD_UM`, `HYPE-USD_UM`, `XAU-USD_UM`: prices already USD.
  - Contract = ctVal × ctMult (BTC 0.01, SOL 0.1, HYPE 0.1, XAU 0.01 oz).
- **Gold:** OKX's XAU index is spot gold, not the XAUT token → `wrapper_basis`.
- **Fees (row 55):** taker 0.03% of notional capped at 7% of premium; exercise
  min(0.02% × notional, 7% × settlement value). Assumed the same for _UM.
- **Settlement / cutoff:** 30-min index TWAP (OKX options guide). Trades seen 20.5 min before
  the 2026-12-13 08:00 expiry and none later → 20-min cutoff (row 108).
- **Simple Options (not integrated, row 92):** a separate OKX product with
  options on 12 xStocks (xSPY, xNVDA, xTSLA, xQQQ …), buy and sell. Undocumented
  public endpoints `/priapi/v1/sfp/simple-option/supportedInstFamily` and
  `/products?instFamily=XSPY-USDT`. Empty on weekends; integrate from a
  weekday capture. If they are the same xStock tokens as Olive's, there is no
  wrapper gap.

## Gate

- **Read:** public REST `/options/contracts` + tickers per `{U}_USDT` (rows 58–61), only for
  underlyings in `/options/underlyings` (30-min listing cache); requests time out at 11 s — Gate's
  server takes up to ~9.5 s at times (row 121).
- **Fees (row 59):** taker 0.03% (BTC/ETH) / 0.05% (others) capped at 12.5% of
  premium; settle 0.015% capped at 12.5% of intrinsic.
- **CL (row 117):** Gate's `CL_USDT` oil family → the app's WTI row, flagged `wrapper_basis`; 1 barrel
  per contract, 08:00 UTC expiries.
- **Index incident (row 110):** 2026-12-14 ~02:05–02:35 UTC the options `index_price` sat 0.7–1.15% under
  Gate's own spot/futures on every crypto underlying; makers quoted off it (`index_drift`).
- **Settles:** USDT, on a **USDT price** (8 bps over Deribit's on 19 expiries, `/options/settlements`, row 129);
  window assumed 0.5 h. No pre-expiry halt: ETH dailies filled at 07:59:59 before
  the 08:00 expiry (row 108).

## Paradex

- **Read:** public REST markets + `/markets/summary?market=ALL` (rows 65–68, 96). The ALL summary is ~9.7 MB (16.8k markets, 918 KB gzipped): one read per cycle shared by every underlying, 25 s deadline; one shared `/markets` read, served stale while it refreshes (row 116).
- **TradFi (rows 96, 105, 112):** equities META NVDA SPCX MU MSTR TSLA LLY AAPL AMZN MSFT AMD SNDK
  NET NKE BB PLTR DELL, ANT, US500 and US100 expire **21:00 UTC** on New York's calendar: a holiday week
  expires the day before (2026-12-24 at 18:00, the early close; 2026-12-31), 20:00 UTC under US
  daylight time (CL 18:30, XAU 17:30). Hypercall lists the holidays themselves (2026-12-25,
  2027-01-01), so those weeks don't pair. Fractional strikes are written `11_5` in the symbol.
  They moved from 16:00 between 2026-11-22 and 2026-12-09, already-listed contracts
  included, so the adapter takes each
  market's own `expiry_at`. CL oil (→ the app's WTI row, 19:30 UTC like Derive's WTI) and
  XAU gold (→ the XAUT row, 18:30 UTC) carry `wrapper_basis`. Settles on a 30-min TWAP of
  Paradex's oracle (a weighted median of Pyth, Stork and exchange perps). Books are often
  empty at weekends and in US pre-market, but NVDA options filled on Saturday 2026-12-12
  (27 of 33 recent fills off-session) → `stockHours: 'always'` (row 108).
- **Fees (row 66):** retail 0%; modelled at the Pro/API 0.01% taker capped at
  12.5% + 0.0075% settlement on ITM legs.
- **Settles:** USDC, 30-min TWAP of the Paradex spot oracle ending at expiry.
- **Account note:** "Margin Ratio" = maintenance margin ÷ equity; liquidation
  at 100%. Deposits arrive by Hyperlane (~10 s); the balance updates a little later.

## Aevo

- **Read (row 91):** `GET /markets?asset=X&instrument_type=OPTION` (expiries,
  cached), one `GET /options-chain?asset=X&expiry=<ns>` per expiry (bid/ask
  USD per coin + size in coin + IV), `GET /index?asset=X`. BTC, ETH, SOL, HYPE only.
  The expiry reads run concurrently at the 5/s pace: 12 BTC/ETH expiries in ~3.4 s from the VPS,
  ~12 s one after another, past the 12 s chain deadline (row 118).
  Expiries within 7 days are read every cycle, the stalest half of the rest each cycle (so each far one
  every other cycle, ≤ ~2 polls old): the four assets share the 5/s limiter, and all 40 reads a cycle
  still missed the deadline (row 119). No bulk endpoint (`/options-chain` needs `expiry`).
- **Fees (docs):** taker 0.05% of index notional capped at 12.5% of premium;
  settlement 0.015% capped at 12.5% of payout on Friday expiries (charged
  every expiry, conservative).
- **Settles:** 08:00 UTC, USDC, on the Aevo index (median-filtered CEX spot).
- **Gaps:** settlement averaging window (single print assumed), halt (30 min
  assumed), SOL/HYPE specs and rate limits undocumented. Liquidity: one maker,
  ~1.6 BTC a side near the money.

## RFQ facilities (manual-RFQ helper, rows 124-125)

The app never sends an RFQ (no keys); the RFQ tab only says what price one would have to beat. Read 2026-12-25:

| Venue | Options RFQ minimum | RFQ taker fee | Access | Evidence |
|---|---|---|---|---|
| Hypercall | none stated; 1-10 legs; v1 quotes firm 30 s, all-or-nothing | 0% | RFQ v2: listed accounts during rollout | docs RFQ v2, venue-rules/fees |
| Paradex | ≥ the largest leg's block minimum: BTC 0.001, ETH 0.1, HYPE 1 (others not stated); ≤ 25 legs | 0% (makers pay the maker fee) | enable RFQ on the account (`/account/paradigm/enable`) | docs rfq-create, trading-fees |
| Derive | none stated (100 × `minimum_amount` per leg is the *block trade* rule); fills seen from 0.01 BTC, 0.1 ETH, 2 NVDA; RFQ open 30 min by default | taker notional rate on both sides + $0.5 base per trade | session key with `trade:rfq:<asset>` | docs trading/rfq, reference/fees, live `get_all_instruments` |
| OKX | absolute notional ≥ US$1,000 (one regional page: US$10,000); ≤ 15 legs, ≤ 100 named counterparties | not stated | block trading on the account | help "Building RFQs", "Block trading basics" |
| Deribit | options blocks ≥ 25 BTC / 250 ETH | not read | API key with `block_rfq` scope; anonymous needs ≥ 5 makers | help-centre figures via search (the page refuses automated reads); API create_block_rfq |
| Coincall | not stated; block-trade request endpoints exist | not stated | block-trade access | API docs; its "public" RFQ-trades endpoint answers `token auth fail` |
| Gate, Aevo | no options RFQ found (Gate: OTC spot quotes only; Aevo's OTC product discontinued) | | | |

Public RFQ fills (row 126, read once a minute): Derive `public/get_trade_history` lists every option fill twice (maker and
taker rows, same `trade_id`); RFQ fills carry an `rfq_id`, the taker row is the requester's side, and each row has the mark
and index at the fill — plus the wallet, subaccount and tx hash, which the app never keeps. A page of 100 covered 1.7 h of BTC
on 2026-12-25. OKX `GET /api/v5/rfq/public-trades` lists blocks (legs with instId, side, sz in contracts, px; `inverse`
families price in coin) — 100 blocks covered 22 h; no mark. First local read: Derive requester buys filled a median +0.7% over
mark on BTC, +11% on ETH, +13% on NVDA (weekend, thin); sells near mark.

Flips on Derive (row 128): a book order far off its mark whose other side could be done by RFQ on Derive itself. Read by
contract, `get_trade_history` hides an RFQ's other legs; read at the fill's timestamp across the currency, it shows them all.

## Not integrated

- **Panoptic:** perpetual options (streaming premium, no expiry) — their
  payoff never converges with a dated option, so they can't hedge one (row 93).
- **Derive US500/US100 → SPYX/QQQX:** settles on futures; see rows 94–95.
- **Bybit, Binance:** geo-block the US host.
