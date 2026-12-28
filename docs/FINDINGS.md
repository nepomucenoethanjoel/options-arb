# Findings and playbook

What the research behind this app has established, in plain terms, plus how
to act on what the dashboard and alerts show. Measured facts cite their
DATA_SOURCES.md row; dates are UTC. Nothing here is trading advice — it is
what the data showed when it was checked.

## 1. Where the edge comes from

- **Olive is usually the cheap side.** Its AMM prices every strike at one
  model vol (an EWMA of realized vol), which has run well below market
  implied vol — e.g. BTC 45.5% vs ~61–62% on OKX/Coincall/Hypercall on
  2026-11-20; QQQ 31.5% vs ~52% (Callput) / ~57% (Coincall). The trade is:
  buy on Olive, sell the same option on a venue that lets you short.
- **Olive's capacity is the bottleneck, not the hedge venue.** A pool can
  only write its free collateral. On 2026-11-21 the largest was SOL calls
  ≈ $1,001; BTC calls $34; most xStock pools $0–$240. Per-contract edges can
  be large (BTC puts ~$150/contract vs OKX) while the honest clip total is
  a few dollars. The pool watcher alerts when capacity appears on a market
  you can hedge.
- **When Olive's pools are nearly full, Olive is expensive.** Its borrow
  rate climbs the quadratic curve toward 170% (tokens) / 160% (USDC), and
  that rate goes straight into the option price — on 2026-11-23 Olive priced
  an ETH Feb-27 3400 put at $3,147 (intrinsic ~$1,605) and a BTC Dec-25 71k
  call at $3,851 vs Hypercall's $954. Those rows only "profit" by selling to
  Olive (`direction_limited`); there is nothing to buy until pools free up.
- **A brokerage hedge doesn't help yet.** One US-listed option covers 100
  shares ($35k+ of TSLA, $62k of QQQ); Olive's whole TSLAX pool was ~4 shares
  of capacity. US options are also American-style and physically settled.
  Revisit if Olive's stock pools reach ~$50k.

## 2. Olive (Solana)

- **Rates changed 2026-11-17** (no announcement): β 2500 → 10000 and the
  borrow curve became quadratic above the 75% kink (rows 78–79). Big orders
  pay noticeably more than the quoted price — the app's fill model prices this.
- **Demand surface since 2026-11-25 (row 99):** buys pay a vol markup that
  their own size pushes up — about 1.5 × (amount spent ÷ depth), with depth
  only ~6–8% of what the pool holds on that side. On 2026-11-28 an ATM
  30-day $500 buy paid **+45% over the flat price on BTC calls, +36% SOL
  calls, +114% ETH calls**; put sides hold $1–$600, so puts cost +100% or
  more even at $100. The extra ("push") is refunded only if you sell back to
  Olive — held to expiry it is lost. The app prices it (quote + fill model),
  so many Olive rows that used to look profitable no longer do.
- **Fee:** min(5 bp × qty × spot, 10% × premium) since 2026-10-21 (row 77).
  Visible in Olive's "Breakeven" column (breakeven − entry ≈ fee per contract).
- **Can't open inside 24 h of expiry** (row 81). The app flags those legs
  `trading_cutoff`.
- **Expiry can be any time 1 day–1 year out, including 17:00 UTC for stocks**
  (row 90) — so an Olive leg can expire with Callput's (17:00) or a US close
  (21:00 UTC in winter).
- **Wrapper tokens:** stock rows trade Olive's xStocks (SPYX, QQQX, TSLAX …).
  One token ≠ one share; see §6. The app now quotes Olive at K × (token/ETF
  spot) and prices per share (row 94).
- **Wallet:** opening an option creates new Solana accounts (~0.0015–0.003 SOL
  rent each). With too little SOL the transaction simulation fails — the
  console shows only a "Program data:" event line, not the reason.
  Keep ~0.02 SOL.
- **Settlement:** Olive's keeper settles in the expiry second; calls pay the
  token, puts USDC (row 15). (`VENUE_SPECS.olive.settlementAsset` still says
  USDC for calls — known, cosmetic for now.)

## 3. Hypercall (single market makers)

- **Mispricings happen and fill.** On 2026-11-20 the only BTC maker bid
  $195.03 for BTC-20261127-46000-P when Hypercall's own model said ~$48; a
  0.01 RFQ sale filled at the quote with zero fees; the maker withdrew the
  strike ~40 min later (row 82). Since then the owner has filled the ANT maker
  at size (125 sets, then 500 puts), so `single_maker` is informational: those
  pairs count in the headline (row 108). The risk it names is concentration —
  one maker can reprice or pull (it did on 2026-12-09).
- **Maker-quote alerts** catch these: a separate Discord message when a
  single-maker quote crosses a clean book after fees (≥ $5/contract, ≥ $10
  total by default), with the maker's size, Hypercall's model price and an
  estimated margin. Detection latency ≈ one cycle (~35 s) + up to one more.
- **Most maker quotes are fair (row 101).** On 2026-12-03 the one BTC maker
  re-quoted every ~3 s, tracking spot, at prices in line with OKX/Coincall/
  Deribit — big "maker" edges then were really Olive being cheap, payable
  through OKX too. So a maker alert now also needs the maker route to pay
  ≥ 2× the best route without a single maker (`MAKER_ALERT_MIN_CLEAN_MULTIPLE`),
  or be the only profitable route — as the 46000-P on 2026-11-20 was. The
  alert shows that multiple; `/api/maker-hits` lists current hits.
- **ANT: a standing maker-vs-book gap (row 102).** Hypercall's ANT maker bids far above Derive's
  asks on the same instruments (same index, same 21:00 UTC expiry): on 2026-12-05 26 strikes crossed,
  Dec-18 edges $3–5.60/contract (up to ~1.5× the option's price), ≈ $4k gross at Derive's top size,
  and it held through every 10-s poll for minutes and through steady arb flow. Matched fills show it
  traded since 2026-12-03 03:47 UTC, edges $0.4–1.2 at first, $3–4 by Dec-4 evening. Derive's book
  (~80/strike) and cash, not Hypercall, limit the size. Risks: settlement rules differ (Derive ~2-min
  close average vs Hypercall's 30-min) — only partly cancelled by holding calls and puts; and the
  Hypercall shorts margin alone (a rally is the danger with more calls than puts).
- **Maker alerts now count the share of the price too** (`MAKER_ALERT_MIN_NET_PCT`, 10%): a $7 ANT
  option netting $3.87 is a 54% edge but never reached $5/contract, so ANT never alerted before.
- **Venue risk (row 103):** Hypercall's contracts can be upgraded by a 2-of-3 multisig through a
  30-second timelock, and one operator key runs the sequencer; no audit is published. Keep only the
  position's margin plus a modest buffer there and withdraw after each settlement. The box alerts on any
  admin change (`🛡 CONTRACTS`).
- **How the ANT gap ended (row 104).** On 2026-12-09 ~05:40 UTC the maker repriced to Derive's level
  (a new package would lose $2.60/set), so a position opened 2026-12-05 closed at ~97% of its
  hold-to-expiry edge, shedding the settlement-gap, liquidation and contract risk. Plan the exit on
  convergence, not at expiry; and mid-trade the maker's width blew out (~$37/set on 2026-12-07), so keep
  enough margin never to need an exit while it is wide. The shape — one maker on a young venue, a new
  underlying, the same contract deeper elsewhere — is what the `🆕 / 📅 / 📐` watcher looks for: ANT's
  package reads 53 vols on it; the whole live market on 2026-12-09 peaked at 7.8.
- **An alert's maker price is up to a cycle old:** the exact price lasts
  ~3–6 s; what persists is the maker's pricing (the 46000-P stayed ~40 min).
  Hypercall's RFQ gives a fresh quote when you trade.
- **IV direction blind spot (fixed, row 84):** a maker venue's IV is its
  oracle (Deribit's), not the maker's quote — the engine now also evaluates
  pairs whose *prices* cross (`iv_inverted`), and since 2026-12-28 such a
  route is the row's trade when it pays the most (before, the Profit tab hid it).
- **Margin & liquidation (row 83):** portfolio margin, MM = 0.85 × IM;
  IM = max(weighted 17-scenario loss, 1.5% × strike) (+1% × spot inside 48 h).
  Resting sell orders reserve far more than filled RFQ positions (~$11.5k vs
  ~$3.8k per BTC 46000-P contract). Spot input is Hyperliquid's `oraclePx`
  (every 2 s), vol is Deribit IV; liquidation checks every 5 s, buys shorts
  back at best ask + 0.5–10% bonus, full liquidation after 20 min.

## 4. Callput (Base)

- **Spreads only** (row 87): the product offers call/put spreads; single-leg
  feed quotes are not fills (`spread_only`). Every one of 71 requests in a
  week was a spread.
- **Mechanics (rows 85, 88):** a request fills in 2–13 s or is cancelled with
  a full refund; 0.00006 ETH keeper fee per request either way. $1k–5k
  requests were cancelled ~50% of the time (size limit). Sell (credit)
  spreads deposit width × size + a small fee and are paid the credit in the
  fill transaction.
- **Fees bite on cheap spreads:** the 12.5%-of-premium cap applies per leg,
  so a $0.80 spread paid ~$0.10 fee + ~$0.10 keeper fee (≈25%).
- **Settlement (row 89):** posts ~2.5 min after expiry, every day; crypto
  settles ~+6 bps above Deribit's delivery price, consistently.
- **Open question:** does a spread's price equal the sum of its legs' feed
  quotes (bought at mark·(1+rpBuy), sold at mark·(1−rpSell))? The in-server
  recorder (`/api/callput-fills`) captures the feed at each request to answer
  this; check its summary after a few weekdays.
- **The structure worth building if that holds:** buy an Olive call at A,
  sell a Callput call spread A/B — the A legs cancel, you keep a free long
  call at B and lock credit − Olive premium − fees − capital. Mainly useful
  for stocks, where Callput is the only hedge.

## 5. Other venues

- **Paradex's stock options went invisible (row 105).** Between 2026-11-22 and 2026-12-09 Paradex moved its TradFi expiries
  (stocks, ANT, US500/US100) from 16:00 to 21:00 UTC — including contracts already listed — and the
  adapter's fixed-hour check silently dropped all of them. Fixed: each market's own `expiry_at` is used.
  This also brings ANT (a third venue beside Derive and Hypercall), US500/US100 (three venues, Hypercall as
  `SP500`/`XYZ100`), LLY, TSLA and Derive-WTI ↔ Paradex-CL (both 19:30 UTC). Open: whether Paradex's
  TradFi books quote at all in US hours — they were empty at every capture so far.
- **A $43 "edge" that is futures basis (row 105).** US500 Dec-18 7250-C: Derive bid 127 vs Hypercall ask
  84 looks like ANT again, but Derive prices US500 off its assigned future (forward 7296.8) and Hypercall
  off the spot oracle (parity forward ~7230): Derive calls are rich and puts cheap by the same ~67 points.
  Derive US500/US100/WTI quotes now carry `wrapper_basis`; check forwards (parity) before trusting any
  cross between a futures-settled and a spot-settled product.
- **Weekend stock crosses were hidden (row 107).** `market_closed` blocked every stock pair outside the
  NYSE session, but Derive's NVDA options fill every day and hour and Hypercall quotes and fills on
  weekends. NVDA Dec-16 puts, buy Derive / sell Hypercall, were invisible on Sunday 2026-12-13. The flag
  now follows each pair's venues.
- **Gate's options index stuck ~1% low (row 110).** 2026-12-14 ~02:05–02:35 UTC Gate's `/options/underlyings`
  index sat 0.7–1.15% under its own spot and futures on every crypto underlying, and makers quoted off it, so
  OKX/Deribit → Gate looked like thousands of dollars on BTC/ETH puts for ~30 min. Such legs now carry
  `index_drift` and the gap is labelled "index drift" in the lasting-gap lane. **Coincall's index is a
  forward** (+0.1% on a 0.5-day expiry, +2.7% at 283 days over the others' spot), so Coincall is left out of
  the drift check.
- **Paradex fractional strikes were skipped (row 112).** Paradex writes 11.5 as `11_5` in a market's
  name, and the adapter's name check took digits and dots only, so every fractional strike was dropped:
  on 2026-12-16 NEAR 74 of 86 live contracts, HYPE 52, CL 48, MSTR 14. Fixed, and AAPL AMZN MSFT AMD
  SNDK (pair with Hypercall) plus NET NKE BB STRK (Paradex-only) are now read.
- **Recurring BTC/ETH call gaps into Hypercall were mostly the USDT price (row 129).** Hypercall, Coincall, Gate and Callput settle
  BTC/ETH on USDT prices, the other venues on USD ones; USDT prices ran a median 11.5 bps higher over 60 days (~$57 per BTC, ~$35 on
  2026-12-27). Selling a call to a USDT venue against a USD hedge pays that out in the money: 42 recorded calls went from a median
  +$6.57 per BTC to −$6.44, 10 still positive. The net now takes it off. Where it helps (puts sold there, calls bought there) it is
  not added: it is basis, and it moves.
- **Derive US500/US100 rows showed the futures basis as net (row 129).** The level check compared the two venues' indices, but Derive
  settles on its future: a US100 call showed +$232 net, now about −$20 to −$60 on such rows. They never reached alerts or totals.
- **XAUT on OKX is spot gold, not the token (row 106).** XAUT Dec-11 3750-C: buy Derive 33.30 / sell OKX
  43.60 showed +$7.02 net, but OKX prices off XAU (3770.7) and Derive off XAUT (3754.0); on one level the
  gap took $8.69 of the $9.30 edge (net −$2.79). Wrapper pairs' net figures now subtract that level gap.

- **Derive (row 95):** US500/US100 options settle on the 30-s VWAP of the
  assigned **future** at 16:00 ET, not the cash index; NVDA on a 2-min spot
  TWAP. Its RWA markets trade 23/5.
- **Aevo (row 91):** BTC/ETH/SOL/HYPE; one maker ~1.6 BTC a side near the
  money; settlement window undocumented.
- **OKX (row 92):** USD-margined SOL/HYPE/gold options alongside BTC/ETH.
  **Simple Options** lists 12 xStock options you can buy and sell — not yet
  integrated (empty on weekends; build from a weekday capture). If they are
  the same xStock tokens as Olive's, there is no wrapper gap.
- **Paradex:** "Margin Ratio" = maintenance margin ÷ equity; liquidation at
  100%, not when it gets low. Its stock/gold options expire **16:00 UTC** and
  settle on its own oracle TWAP (row 96); MSTR is the only hedge for Olive's MSTRX.
- **Expiry times differ by venue for stocks** (Paradex 16:00, Callput 17:00,
  Hypercall/Derive 21:00 UTC); rows are now split by expiry time, so a pair's
  legs always settle at the same instant (row 96).
- **Panoptic:** perpetual options — can't hedge a dated option.

- **Derive's mark can be far from what makers pay (row 128, 2026-12-26).** ZEC-20270326-2000-C was marked 51.8 and offered at 43.70; a
  1-contract RFQ to sell was quoted 21.00, next to Derive's own 19.80 bid. Paradex marked it 32.8, and every quoted ZEC call nearby was
  offered under its mark. A low offer with its neighbours low too means the mark is off, not that the offer is cheap.

## 6. Tokens vs ETFs vs indices (row 94)

One month of hourly data (2026-10-22 → 11-21):

| Pair | Ratio (NYSE hours) | Noise | Notes |
|---|---|---|---|
| S&P 500 / SPY | 10.029 | 6.6 bps | slow dividend/fee drift |
| Nasdaq-100 / QQQ | 41.104 | 7.0 bps | same |
| SPYX / SPY | 1.0069 | 46 bps (27 near close) | max gap 2.8% |
| QQQX / QQQ | 1.0034 | 65 bps (43 near close) | max gap 3.8% |

- **Index ↔ ETF is tiny and predictable; token ↔ ETF is the real basis.**
- **Weekends are where it bites:** tokens (and Derive's indices) keep trading;
  SPY/QQQ gapped −2.3%…+2.8% at Monday opens while the tokens' Sunday prices
  had moved −0.7%…+0.65%.
- **For hedging:** settle at a weekday US close if you can (1σ basis ≈ $1.9 per
  SPYX unit, $2.7 per QQQX unit); weekend/overnight expiries carry 1–3%.

## 7. Bridging notes

- **Jumper → NEAR Intents stuck at "pending":** the deposit can sit unnoticed
  at the deposit address. Submitting the deposit tx hash to NEAR Intents'
  1Click API (`POST /v0/deposit/submit` with `txHash` + `depositAddress`)
  got it processed within ~1 minute. Refunds go back to the origin address.
- **Hyperlane → Paradex:** delivered in ~10 s; the Paradex balance appears a
  little later under Transfers.

## 8. Reading the dashboard

- **Headline totals** count only clean, tradable rows at the honest clip size
  (fill-model aware). Everything else is still in the table with its flags.
- **Flags** (full list in the README): non-executable (`thin_book`, `one_sided` — read
  on the side each leg trades — `spread_only`, `trading_cutoff` …), headline-blocking
  (`wrapper_basis`, `market_closed`, `size_unknown`, `indicative_quote` …), informational
  (`single_maker`, `wide_book`, `price_distortion`, `iv_inverted`,
  `settlement_asset_mismatch` …) — row 108.
- **Position calculator** (row drawer): enter your capital once (kept in the browser); the drawer
  sizes selling on the pair's sell venue and hedging on its buy venue at this cycle's quotes —
  margin per contract, max contracts, and the spot where the short venue liquidates now, in the
  last 24 h and at IV +20 pts. The short venue never sees the hedge. Rows are sized so liquidation
  sits 5σ, 4σ and 3σ from spot (σ = the sell venue's mark IV × √T), with the lognormal chance of
  touching the level before expiry, 2·N(−σ); real tails and gaps are fatter than that. Matches the owner's Hypercall
  ticket (NVDA 128-C: IM $3,480.47 / MM $2,958.40 for 200).
- **Hypercall account panel** (row 109): paste your Hypercall wallet address once (kept in your
  browser); the dashboard reads your positions, equity and requirements from Hypercall every 15 s and
  shows where the whole account liquidates per underlying (now, last 24 h, IV +20 pts, σ and touch
  odds). A Hypercall short in the drawer is then sized against the account — the account's
  liquidation at 5σ / 4σ / 3σ and the most its equity opens. Hypercall's per-position "Liq. Px" is
  not the account's level: all positions share one margin.
- **Lasting tab / ⏳ notices** (row 110): gaps that stayed open, not flashes — a clean pair open 5+ min
  (short absences joined) peaking at $25+, labelled by cause: index drift, Olive AMM vol, RFQ maker, a book
  far off its mark, or a plain book gap. Since 2026-12-27
  a ⏳ notice goes by return: the gap must pay $2.50+ on $1,000 of capital and be worth $10+ right now, and one
  event (say Hypercall overpaying for BTC, whatever the strike or hedge venue) is one message an hour. Big BTC
  totals on thin returns are listed, not posted; small NVDA, ANT and ZEC gaps that pay well now post.
  Since 2026-12-16 both this lane and the Gaps tab see every profitable route on a contract, not only the
  best four (row 111): gap counts from before then undercount contracts quoted on many venues.
- **Capital drag** is 8% a year on what the pair locks: the long premium plus the short
  venue's initial margin (Hypercall's portfolio model, else Derive's standard margin),
  never more than full collateral (row 108). It is an opportunity cost, not a fee. Since 2026-12-26
  trades expiring within 14 days carry none (`CAPITAL_FREE_DAYS`, row 127): short-dated nets, totals
  and gap counts from before then are lower by it, so don't compare them across that date.
- **Matched pairs aren't risk-free:** both legs converge at expiry only if
  they settle on the same price. Where the two venues take it differently (Derive's
  stock options on the close, Hypercall's on a 30-min average by its docs) the tables and alerts
  show a closing-price risk per clip, often more than the profit on small stock gaps (row 130).
  Other measured differences (row 89: Callput vs Deribit
  ≈ 6 bps; Paradex 30-min TWAP vs Olive's single print ≈ ±$25 on 0.1 BTC).
- **Margin on the short venue** is the one real risk of a matched pair: the
  short leg can be liquidated before expiry while the Olive long is still
  open. Watch the short venue's margin ratio.

## 9. Open items

| Item | What closes it |
|---|---|
| Callput spread pricing vs feed | a few weekdays of `/api/callput-fills` records |
| OKX Simple Options adapter | a weekday capture of `/priapi/v1/sfp/simple-option/products` |
| AMD, SNDK on the box (Hypercall × Paradex, row 112) | add them to `UNDERLYINGS` in `/opt/options-arb/server/.env`, restart |
| MSTR, DOGE, LTC, AAVE, WLFI, BNB, TRUMP on the box | add them to `UNDERLYINGS` in `/opt/options-arb/server/.env`, restart |
| Paradex TradFi weekday books | check META/NVDA/MSTR rows on a weekday (weekend capture had marks only) |
| Silver (Olive SLVON ↔ Coincall XAG) | a measured, stable SLVON/XAG ratio (~0.906 on one snapshot) |
| Wrapper basis at Olive's own oracle | Pyth history (needs a key) or Olive's own history |
| OKX / Paradex / Aevo pre-expiry cutoff | trade history in the last 20–30 min before an 08:00 expiry (OKX: a fill at T−20.5 min, none later; Paradex delists expired dailies with their trades — read a still-listed one just before expiry) |
| Derive margin for assets it doesn't list (ANT) | Derive's own margin on an ANT short (the app assumes WTI's 0.375 / 0.325) |
| Derive ANT/XAUT settlement | undocumented — ANT inferred from the 2026-12-04 print (row 102); confirm with Derive |
| Hypercall stock settlement (row 130) | its docs say a 30-min average, but one NVDA expiry paid 1.2¢ from Derive's close: compare a few of the owner's settled prices with both; ANT is not in its docs' equity list |
| Olive call settlement asset in `VENUE_SPECS` | set calls → underlying (golden replay needs re-recording) |
| Olive order rate on small pools (row 99) | model the fixed-rate premium from `fixedRateWheel` as Olive's client does (2 fills off by 3–6%) |
| Olive demand-surface sell-back value | price the refund when closing early (client `D`: min(worth, held)) — the app assumes hold-to-expiry |
