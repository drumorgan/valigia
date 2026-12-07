# Valigia — Torn City Travel Arbitrage Tool

## Claude Code Working Document

This doc reflects the app as it actually exists today (April 2026), not the
original kickoff spec. For the pre-rewrite scaffolding history, see the
`archive/pre-rewrite-scaffold` branch on GitHub (do not merge — it predates
the current app entirely).

-----

## Deployment & GitHub Workflow

- **Always push changes all the way through**: After committing and pushing
  to a feature branch, create a pull request and merge it to `main` yourself.
  Do not leave changes sitting on a feature branch or ask the user to
  manually create/merge PRs.
- **Use MCP tools** (`mcp__github__create_pull_request` and
  `mcp__github__merge_pull_request`) — these are loaded in current sessions.
  Fall back to the GitHub REST API via `curl` against
  `https://api.github.com/repos/drumorgan/valigia` with `GITHUB_TOKEN`
  only if MCP tools are not available.
- **Never forget the PR step**: Every task that changes code MUST end with:
  commit → push → create PR → merge PR. This is not optional.
- Merging to `main` triggers GitHub Actions → FTP deploy. Skipping the
  merge step means changes never reach the live site.
- **Exception — archive branches.** Any branch matching `archive/*` is
  historical-only and MUST NOT be PR'd or merged to `main`. The
  PostToolUse push-reminder hook applies to feature branches only —
  ignore it for archive pushes and note why in your response.
- **Supabase migrations**: After merging SQL migration files, remind the
  user to run the SQL manually in the Supabase Dashboard SQL Editor, since
  migrations are not auto-applied.

-----

## What This App Does

Valigia is a travel arbitrage calculator for Torn City. Players log in with
their Torn API key (encrypted server-side, never in the browser after
login), and the app:

1. Pulls live abroad buy prices from the **YATA community API** (no key
   needed, community-sourced)
1. Uses a **shared Supabase cache** of item market sell prices, topped off
   on each visit from the Torn API
1. Ranks every abroad item by profit margin and profit/hour
1. Maintains a **crowd-sourced bazaar pool** in Supabase so every user's
   scans contribute to discovering underpriced bazaar listings for everyone
1. Surfaces the single best current action ("Best Run Right Now") —
   travel run OR verified bazaar deal, whichever has higher profit/hr

-----

## Tech Stack

- **Vanilla JS ES modules + Vite** — no React, no Vue
- **Supabase** — encrypted API keys, shared sell-price cache, bazaar pool,
  community stats
- **Supabase Edge Functions** — `torn-proxy` (API proxy), `set-api-key`
  (encrypt + store), `auto-login` (decrypt for session)
- **YATA API** (`yata.yt`) — abroad buy prices, fetched directly from the
  browser (no CORS issues)
- **GitHub Actions → FTP → InMotion cPanel** — same deploy pipeline as all
  GiroVagabondo apps
- **Hosted at:** `valigia.girovagabondo.com`

-----

## Critical Constraints

- **iPad only — no browser DevTools.** All errors must surface via
  `showToast()` or visible `<details>` elements. Never `console.log` only.
- **No React.** Vanilla JS only.
- **All Torn API calls go through the `torn-proxy` Edge Function.** CORS
  blocks direct browser fetch to the Torn API.
- **API key never in `localStorage` after login.** The raw key flows:
  `user enters key` → `set-api-key` edge function encrypts (AES-256-GCM)
  and stores in `player_secrets` → browser keeps only `player_id`. On
  subsequent calls, `auto-login` decrypts server-side for the session.

-----

## Supabase Schema — Current

All migrations live in `supabase/migrations/` (run manually in the SQL
editor; Supabase does not auto-apply them).

| Table | Purpose |
|---|---|
| `player_secrets` | AES-256-GCM encrypted API keys. Service-role-only. |
| `sell_prices` | Shared cache of item market sell prices (item_id PK). `price` = qty-filtered effective floor (skips 1-unit loss-leaders), used by Travel profit math. `min_price` = absolute cheapest listing regardless of qty, used by the Watchlist matcher so single-unit opportunities below a user's threshold still fire. Written by both the web app and the PDA userscript's Item Market runner. |
| `bazaar_prices` | Crowd-sourced bazaar pool (item_id + bazaar_owner_id composite key, with `miss_count` for pool hygiene). Written by the web-app scanner and the PDA userscript's Bazaar runner. |
| `abroad_prices` | First-party travel-shop observations (item_id + destination composite key). Written ONLY by the `ingest-travel-shop` edge function, which validates the submitting key's `player_id` before upserting. Publicly readable. Resurrected in migration 013 to carry live PDA scrapes. |
| `community_stats` | Single-row spin counter. |
| `yata_snapshots` | Short-term stock-history samples that feed the depletion-slope fitter in `stock-forecast.js`. 48 h prune window. Two writers: the web app's `recordSnapshots()` (merged YATA + scrape on dashboard load) and a DB trigger on `abroad_prices` that mirrors every PDA-scrape change into here too, so a user who only uses PDA still contributes slope samples (migration 025). Concurrent writers are dedupped at the DB level via a unique index on `(item_id, destination, snapped_minute)` where `snapped_minute` rounds `snapped_at` to the minute (migration 026). A third writer, the `cron-snapshot-yata` edge function (migration 039), polls YATA every 5 min and writes here server-side so depletion slopes build even at zero user activity. Since forecast model v3, `snapped_at` carries the OBSERVATION time (YATA's per-country `update` field / a scrape's `observed_at`), not the write time, and writers stale-guard against the newest stored row so a lagging YATA payload can't register phantom transitions. Both writers read "latest per shelf" via the `get_latest_yata_snapshots()` RPC (migration 041; service-role grant in 042) — the old windowed read silently truncated at PostgREST's 1000-row page and missed quiet shelves. |
| `restock_events` | Append-only log of observed positive stock deltas. Fed by the client's `recordSnapshots()`, an AFTER-UPDATE trigger on `abroad_prices`, and the `cron-snapshot-yata` poller (`source='cron'`, migration 039). 30-day read window powers restock timing estimation in `stock-forecast.js` (see "Restock model (v3)" under Price Selection Logic). `restocked_at`/`pre_observed_at` are observation times bounding the censoring window that tick-attribution resolves. Migration 018. |
| `watchlist_alerts` | Per-player price-drop watchlist (`player_id + item_id` composite key, `max_price` threshold, `venues` array). Writes go exclusively through the `watchlist` edge function (session-token gated); reads are public. Migration 019. |
| `ingest_rate_limits` | Per-`(player_id, endpoint)` gate enforcing a minimum interval between ingest writes. Service-role only (no RLS policies). The `ingest_rate_check()` RPC does an atomic check-and-set with a row-level `FOR UPDATE` lock, returning `false` if the caller's last write was too recent. Migration 027. |
| `te_traders` | Catalog of TornExchange trader pages we scrape (handle PK, optional `torn_player_id`, `submitted_by`, `last_scraped_at`, `last_scrape_ok`, `consecutive_fails`, `item_count`). Writes via the `ingest-te-trader` edge fn only; reads public. Migration 028. |
| `te_buy_prices` | Per-trader standing buy-offers (`handle + item_id` composite key). `buy_price` is what the trader advertises they'll pay per unit. The Sell tab's inventory matcher picks the highest across all traders per item_id. Migration 028. |
| `push_subscriptions` | Web Push endpoints + encryption keys, one row per subscribed device. Endpoints are bearer credentials for messaging the device, so the table is service-role ONLY (RLS with no anon policies); all writes via the `push-alerts` edge function (session-token gated). `fail_count`/pruning keep dead endpoints from burning sends. Migration 043. |
| `departure_alerts` | Per-player per-shelf "leave in X" push configs (`player_id + item_id + destination` PK). `lead_mins` = one-way flight time (player's multiplier applied) + shopping buffer, computed client-side at creation so the sender needs no flight tables. `last_notified_restock_at` dedupes so one physical restock fires one push. Public read; writes via `push-alerts`. Migration 043. |
| `pda_prefs` | Per-player PDA userscript preferences (`player_id` PK). Two fields: (1) `show_indicators` — false puts the userscript in silent mode (no bars/overlays/toasts/badges) while every scrape keeps contributing to the pool; (2) `travel_capacity` (migration 040) — the player's true current carry max, the shared source of truth for the slot count on both surfaces. The userscript auto-detects it off the travel shop's "purchased X / **Y** items" line (reads **Y**, the denominator/capacity, never X the quantity bought — so buying fewer never lowers it, but a real change like the Phase 2 29→28 is captured) and writes it here; the web app reads it on load and applies it exactly (overriding the rough perks estimate, in both directions), and a manual web Slots edit writes back so the in-game overlays converge. Both fields are set from either the website (session-token auth) or the userscript (raw Torn `api_key` auth), through the `pda-prefs` edge function; reads are public (the userscript polls with an anon SELECT, 60 s localStorage cache). Range-checked 10–86. Migration 034, 040. |

**RPC functions** (granted to anon + authenticated):
- `record_scan(found_deal boolean)` — atomic increment after each scan
- `get_player_count()` — live player count from `player_secrets`
- `get_latest_yata_snapshots()` — newest snapshot per (item, destination),
  DISTINCT ON (migration 041; also granted to service_role in 042). Feeds
  the YATA-mirror fallback in `log-sync.js` and the dedup/stale-guard read
  in both snapshot writers.

**Dropped (do not recreate):**
- `secret_audit_log` — was write-only, never read

-----

## Torn API — Key Details

**Base URL:** `https://api.torn.com`
**CORS:** Blocked for direct browser fetch — route everything through
`torn-proxy`.
**Rate limit:** 100 req/min per key.

**Error handling:** Always check `data.error`. Key codes to handle:
- `2` — Invalid key
- `5` — Too many requests
- `10` — Owner in federal jail
- `13` — Key disabled (owner inactive >7 days)
- `16` — Key access level too low

### Calls This App Makes

1. **User identity** — `user/?selections=basic` — validates key, returns
   `player_id`, `name`, `level`.
1. **User perks** — `user/?selections=perks` — auto-detects travel slot
   count and airstrip. Silently no-ops if the key lacks perks permission.
1. **Item catalog** — `torn/?selections=items` — one-time resolution of
   item names → IDs via `item-resolver.js`. Cached in `localStorage`.
1. **Item market sell price** — `market/{itemId}?selections=itemmarket` —
   parallel fetches for stale items in `sell_prices`, stale-first ordering.
1. **Bazaar discovery** — `market/{itemId}?selections=bazaar` (v2) — finds
   new bazaar owners stocking a given item.
1. **Bazaar check** — `user/{bazaarId}?selections=bazaar` (v1) — reads an
   actual bazaar's listings + prices.

YATA abroad prices are fetched directly from `yata.yt/api/v1/travel/export/`
in `src/log-sync.js` (filename is legacy — it's the YATA fetcher now, not
Torn log sync).

-----

## App Flow

### On Load

1. `auto-login` edge function attempts key decrypt from `player_secrets`
   using stored `player_id`.
1. If success: show dashboard. If fail: show login screen for key entry.

### After Login (dashboard)

1. **Resolve item IDs** — `item-resolver.js` ensures every `ABROAD_ITEMS`
   entry has a real ID (cached in `localStorage`, one Torn API call per
   browser).
1. **In parallel:** fetch YATA abroad prices AND detect player travel
   perks from Torn API.
1. **Render shimmer → table** — once YATA prices arrive, render the full
   table with fallback sell prices; rows fill in as live prices resolve.
1. **Top off `sell_prices` cache** — `market.js` picks stale items
   (cached price desc, ~15/visit), fetches fresh market prices in
   parallel via `Promise.allSettled`, writes back to Supabase for
   everyone. Each row updates individually as prices resolve.
1. **Bazaar pre-scan (background)** — `prescanBazaarPool(playerId)` runs
   a small refresh of the bazaar pool (~8 API calls), then
   `findBestBazaarRun(playerId)` picks the best verified deal.
1. **"Best Run Right Now" card** — compares the top travel run against
   the verified bazaar deal by profit/hr and displays whichever wins
   (green accent for bazaar, gold for travel).

### Bazaar Scan (on-demand via scan button)

See `src/bazaar-scanner.js` for the full flow. Four phases:

1. **FREE** — read `sell_prices` and known bazaar sources from Supabase.
1. **DISCOVER** (~8 API calls) — rank items by `(marketPrice / (sourceCount + 1))`
   with jitter, call v2 `market/{id}/bazaar` to find new bazaar owners.
1. **CHECK** (~25 API calls) — check bazaars (least-recently-checked
   first), v1 `user/{id}/bazaar` for actual prices.
1. **WRITE BACK** — upsert hits (resets `miss_count`), increment
   `miss_count` on misses, prune at `MAX_MISS_COUNT = 3`.

Dynamic watchlist extension: any item in `sell_prices` with price ≥
`$50K` auto-joins the watchlist (capped at 150). Deal selection uses
weighted random on `savings × savingsPct`.

### Price Selection Logic

- **Buy prices** — live from YATA on every page load. No staleness logic
  because YATA updates frequently and we re-fetch every visit.
- **Sell prices** — use Supabase cache. Price is considered "fresh" if
  `updated_at` is recent; stale items go to the top of the refresh
  queue each visit.
- **Bazaar pool** — only pool entries with `checked_at` within the last
  10 minutes are eligible for "Best Run Right Now" candidacy, and the
  winner is re-verified with a fresh market fetch before claiming the
  card.

### Restock model (v3) — `stock-forecast.js`

Built around two community-documented Torn shop mechanics:

1. **Quarter-hour ticks.** Restocks land ONLY at xx:00/:15/:30/:45 TCT
   (TCT = UTC). Restock-event times are tick-attributed inside their
   censoring window `(pre_observed_at, restocked_at]` — with ~5-min cron
   sampling that window usually contains exactly one tick, recovering the
   exact refill time. Predictions are likewise snapped forward onto ticks
   (an overdue prediction resolves to the next upcoming tick, never a
   frozen "imminent").
2. **Half-sellout rule.** A sold-out shelf restocks in ~half the time it
   took to sell out. For a currently-empty shelf whose cycle we observed
   (last refill from `restock_events` + zero-crossing from
   `yata_snapshots`), the next restock is computed directly:
   `emptiedAt + (emptiedAt − lastRestockAt)/2`, tick-snapped. Needs only
   ONE prior restock event and adapts per-cycle. Falls back to the
   cadence median (below) when the cycle wasn't observed, the prediction
   is >30 min overdue, or the shelf isn't empty.

The cadence fallback is the median interval between tick-attributed
restocks over 30 days, with a 24 h sanity cap (v2's 120-min gap cap
deleted the entire cadence for slow shelves — flowers run ~10.5 h cycles)
plus an adaptive missed-cycle trim (gaps > 1.75× the provisional median
are treated as observation holes that swallowed a cycle, when ≥4 gaps).

Data quality upstream: all snapshot writers stamp **observation time**
(YATA per-country `update`, scrape `observed_at`) rather than write time,
and stale-guard against the newest stored reading — so duplicate
observers of one physical refill collapse in the minute-dedup indexes
instead of polluting the cadence with phantom 2-minute gaps.

Arrival-time stock runs through `simulateArrivalQty()` (forecast-math.js)
whenever a refill lands during the flight: the full timeline is walked —
deplete → refill → deplete → refill… — modeling EVERY refill in the
window, not just the first. Refills after the first use the
mechanic-derived cycle (1.5 × restockQty ÷ depletion rate, per the
half-sellout rule), cadence median as fallback, floored at one tick.

`forecastStock()` exposes `restockBasis: 'halftime' | 'cadence'` so the
UI can say which model made the timing call. `MODEL_VERSION = 'v3'` tags
every logged prediction; the accuracy pipeline (migrations 035/037/038)
scores v3 against v2 out-of-sample automatically. The pure math lives in
`src/forecast-math.js` (no I/O — unit-tested in `tests/`, reused by
offline tooling); `stock-forecast.js` owns the Supabase I/O and caching.

### Margin Calculations

Sell venue is chosen per row by `pickSellVenue()` (`src/data/sell-venues.js`)
— whichever pays most per unit after fees:

- **market** — Item Market floor × 0.95
- **store** — the catalog's fixed NPC `sell_price`, cash, no fee (Pharmacy
  contraband, Uncut Diamonds, Pearls, Manga…). Cached in localStorage
  under `valigia_item_store_sell_v1`, re-pulled weekly.
- **museum** — museum points × `points_market_rate` (Fossil 20, Meteorite
  15, each Arrowhead 25/6 — Arrowheads only pay as a set of 6 different
  points, flagged in the UI). Skipped when the rate is >3 days old.
  Points table mirrors the userscript's `MUSEUM_SETS` — keep in step.

Non-market venues get a STORE / MUSEUM tag in the Sell column and a
2 / 5 min sell-time instead of the category's.

```
net_sell         = sell_price * (1 - fee)      // fee 0.05 market, 0 store/museum
margin_per_item  = net_sell - buy_price
margin_pct       = (margin_per_item / buy_price) * 100
effective_slots  = min(slot_count, yata_stock) // stock-limited flag if clamped
run_cost         = buy_price * effective_slots
profit_per_run   = margin_per_item * effective_slots
round_trip_mins  = flightMins * 2              // halve flightMins if airstrip
profit_per_hour  = (profit_per_run / round_trip_mins) * 60
```

**Selling abroad (exports, Oct 2026 travel update).** Foreign shops buy
back what they stock: a Black Market pays its current price, every other
shop 75% (`FOREIGN_SELLBACK_RATE`) — official, per Torn's "Traveling 2.0 -
Phase 3" announcement (21/10/26) — max 100 weapon/armor sales per item per
trip (never binds below 86 slots), and
each sale adds to the shelf (no stock limit). Can't be taken abroad: Cars, Halloween Baskets, Parcels,
Presents, Suitcases — some ARE shop-stocked (Hawaii sells Small Suitcases),
so `canTakeAbroad()` (calculator.js; userscript mirror) excludes them by
name (+ catalog type 'Car'). `foreignShopPays()` /
`planExportRun()` in calculator.js; the userscript mirrors them
(`foreignShopPays` / `exportCandidates`) — keep the rate in step. **Torn
cost is checked live:** the cached `sell_prices.price` floor is often a
single listing for armor/weapons and can be hours old (it recommended
Liquid Body Armor to Argentina: bought at $5.95M–$6.0M, shop pays
$5.625M). The cached floor only nominates candidates; an export is shown
only after its live Item Market ladder is fetched and `fillCost()`
prices the load at the average of the cheapest listings covering it
(units capped at what's listed). Web: `getPendingExportChecks()` →
`fetchMarketListings()` (≤20 per load) → `setExportListings()`, 10 min
freshness. Userscript: `splitCheckedExports()` / `checkExportLadders()`,
ladders cached 10 min in localStorage; the board redraws once checks land,
"Before you fly" waits for them. Black Market
membership comes from `abroad_prices.shop_category` (any age — an item's
shop never changes); unscraped shelves assume 75%. **Delisted shelves:**
Phase 3 moved drug listings between countries and YATA / the snapshot
mirror can keep delisted shelves (a player was sent to Canada with Vicodin
no shop there buys). Each destination's current catalog = items seen
within 72 h of its newest PDA scrape (trusted while that scrape is ≤14
days old; catalogs under 5 items ignored — a 6 h window let one partial
scrape shrink Caymans to just Bearer Bond); anything not on it is dropped from exports AND imports
(`fetchShopIntel()` in log-sync.js / the userscript). The snapshot-mirror
fallbacks ignore readings older than 72 h (NOT 6 h — snapshot age is the
last observed change, and a 6 h cutoff emptied the board overnight). Surfaces: the web
**Sell Abroad** card + Best Run card's "Outbound" leg (round trip = export
+ import over the same flight; export-only destinations can win), and in
the PDA picker the Best Run board ("Xanax + sell Flail") and the
"Before you fly" bar's **Sell here** section. The bar's **Buy here** list (0.57.5) is
ranked by profit for a full load (`bestTornSale()` net − shop price, ×
slots capped by stock; empty shelves count a full load after refill),
shows `+$X ea` instead of the sell rate (rate in the tooltip), and hides
loss/no-price rows behind a "N items hidden" note. It's a separate list:
`merged` still feeds Sell here, since an import loss can be an export win. The Sell here
header always renders (0.57.6); with nothing qualifying it explains why
("N items looked close, but none clear $50k/run at live Item Market
prices" or "Nothing this shop buys back is cheaper in Torn") instead of
the section silently vanishing.

Bazaar profit/hr uses a nominal 5-minute transaction time, letting
time-limited bazaar deals correctly dominate multi-hour travel runs
when the savings warrant it.

-----

## User Controls

All persisted in `localStorage`:

- **Slot count** — number input, default 29, min 10, max 86 (Traveling 2.0
  Phase 2: base capacity 10, max 43; 86 on World Tourism Day). Three sources,
  in precedence order: (1) the exact value the PDA userscript auto-detects
  off the travel page, synced via `pda_prefs.travel_capacity` and applied on
  load in both directions; (2) the perks estimate (lower bound, only ever
  raises); (3) the stored/default value. A manual edit writes back to
  `pda_prefs` so the in-game overlays show the same number.
- **Flight type** — dropdown: Standard (default) | Airstrip. Auto-detected
  from perks, manually overridable.
- **Destination filter** — dropdown: All | one specific country.
- **Category filter** — chip buttons: All | Drugs | Plushies | Flowers |
  Artifacts | Contraband | Arms. Category comes from the Torn item
  catalog's `type` (`getItemTypeById` in `item-resolver.js`), cached in
  localStorage. Contraband also matches by name (`CONTRABAND_NAMES` in
  `data/sell-venues.js`) since the catalog label isn't confirmed; Arms =
  Melee/Primary/Secondary/Defensive/Temporary. Anything else is `other`
  and only shows under All.
- **Sort** — click any column header. Default: Profit/hr desc. Negative
  margins always sink to bottom, "no listings" separated beneath.

Controls sit above the table. Any change immediately re-sorts and
re-renders without re-fetching.

-----

## UI Design

**Aesthetic:** Dark cargo terminal. Utilitarian, cinematic, night-mode flight
board. Not a bright dashboard.

**Palette (CSS variables):**

```css
--bg:       #0d0f14;
--surface:  #161a22;
--border:   #252a35;
--accent:   #e8c84a;   /* cargo gold — travel winner */
--positive: #4ae8a0;   /* profit green — bazaar winner */
--warning:  #e8824a;   /* stale amber */
--text:     #c8cdd8;
--muted:    #5a6070;
```

**Typography:** `Syne Mono` (Google Fonts) for all numeric values and item
names. `Syne` for headers and labels. Load both via Google Fonts CDN.

**Table columns:**
`Rank | Item | Destination | Stock | Buy Price | Sell Price | Margin $ | Margin % | Run Cost | Profit/Run | Profit/hr | Flight`

- Profit/hr column: primary sort column — accent color, slightly larger
- Flight column: round-trip e.g. "3h 9m RT"
- Stock column: YATA stock quantity; stock-limited runs show a badge.
  Below the Now/ETA lines, a 48 h step-function sparkline
  (`src/sparkline.js`, fed by `getStockHistory()`) shows the shelf's
  cycle shape — sellout cliffs and refill spikes — from the same
  snapshot history the depletion fitter uses. Hidden when history is
  too thin (<4 in-window samples) or the shelf never left zero.
- Negative margin rows: greyed out, sorted to bottom regardless of sort

**Best Run Right Now card:**
- Travel variant: gold `--accent` styling
- Bazaar variant: green `--positive` styling with "VERIFIED DEAL" badge
  and a direct CTA to the bazaar owner

**Loading behaviour:**
- Shimmer placeholders while sell prices refresh
- Rows populate individually as each `Promise.allSettled` resolves
- Never block the full table on a single slow or failed item

-----

## File Structure

```
valigia.girovagabondo.com/
├── index.html
├── src/
│   ├── main.js              — entry, orchestrates dashboard load flow
│   ├── auth.js              — login/logout, calls set-api-key + auto-login
│   ├── torn-api.js          — torn-proxy fetch helper
│   ├── market.js            — parallel sell-price fetcher, stale-first
│   ├── log-sync.js          — YATA abroad-price fetcher (legacy filename)
│   ├── item-resolver.js     — one-time Torn items catalog → id map
│   ├── supabase.js          — Supabase client init
│   ├── calculator.js        — margin math, stock-limited effective slots
│   ├── ui.js                — table, controls, shimmer, Best Run card
│   ├── bazaar-scanner.js    — pool maintenance + findBestBazaarRun
│   ├── bazaar-ui.js         — scan button, runners-up, community stats
│   ├── watchlist.js         — alert CRUD + 3-venue match resolver
│   ├── watchlist-ui.js      — Watchlist tab + matches card
│   ├── pda-prefs.js         — PDA indicator-toggle data layer (pda_prefs)
│   ├── te-traders.js        — TornExchange trader pool data layer
│   ├── sell-ui.js           — Sell tab (inventory → best TE buyer matcher)
│   ├── styles.css
│   └── data/
│       ├── abroad-items.js      — static destination/type metadata
│       ├── bazaar-watchlist.js  — curated high-value item IDs
│       ├── sell-venues.js       — market/store/museum venue picker + contraband names
│       ├── liquidity.js         — per-category / per-venue sell-time
│       └── destinations.js      — destination list + flight times
├── public/
│   └── valigia-ingest.user.js  — Torn PDA userscript (see "PDA Userscript" below)
├── supabase/
│   ├── functions/
│   │   ├── torn-proxy/           — Torn API CORS proxy
│   │   ├── set-api-key/          — encrypt + store API key
│   │   ├── auto-login/           — decrypt key for session
│   │   ├── ingest-travel-shop/   — validates PDA userscript travel scrapes, upserts abroad_prices
│   │   ├── watchlist/            — session-gated CRUD on watchlist_alerts
│   │   ├── pda-prefs/            — writes to pda_prefs (indicator toggle); session-token (web) or api_key (PDA "V" button) auth
│   │   ├── ingest-te-trader/     — session-gated TornExchange page scraper → te_traders + te_buy_prices
│   │   ├── cron-refresh-traders/ — daily pg_cron-triggered bulk refresh of every te_traders row
│   │   ├── cron-snapshot-yata/   — 5-min pg_cron-triggered YATA poller → yata_snapshots + restock_events (activity-independent forecast data)
│   │   ├── push-alerts/          — session-gated CRUD for push_subscriptions + departure_alerts
│   │   ├── cron-send-alerts/     — 5-min pg_cron-triggered departure-alert sender (server-side v3 forecast + Web Push via npm:web-push)
│   │   └── _shared/              — cors + crypto helpers + forecast-math.js MIRROR (re-copy from src/ when it changes)
│   └── migrations/
│       ├── 001_initial_schema.sql
│       ├── 002_sell_prices.sql
│       ├── 003_drop_unused_tables.sql
│       ├── 004_bazaar_prices.sql
│       ├── 005_community_stats.sql
│       ├── 006_simplify_stats.sql
│       ├── 007_grant_rpc_functions.sql
│       ├── 008_bazaar_miss_count.sql
│       ├── 009_yata_snapshots.sql
│       ├── 010_yata_snapshots_bigint.sql
│       ├── 011_sell_price_depth.sql
│       ├── 012_dedup_yata_snapshots.sql
│       ├── 013_abroad_prices.sql
│       ├── 014_session_token.sql
│       ├── 015_pda_scout_count.sql
│       ├── 016_pda_activity.sql
│       ├── 017_price_bigint.sql
│       ├── 018_restock_events.sql
│       ├── 019_pda_activity_log.sql
│       ├── 020_watchlist_alerts.sql
│       ├── 021_rls_hardening.sql
│       ├── 022_layer2_prep.sql
│       ├── 023_fix_prune_policy.sql
│       ├── 024_sell_prices_min_price.sql
│       ├── 025_snapshot_from_abroad_prices.sql
│       ├── 026_yata_snapshots_dedup_index.sql
│       ├── 027_ingest_rate_limits.sql
│       ├── 028_te_traders.sql
│       ├── 029_get_stats_snapshot.sql
│       ├── 030_restock_cadence_filter.sql
│       ├── 031_cron_refresh_traders.sql
│       ├── 032_points_market_rate.sql
│       ├── 033_points_market_rate_insert_policy.sql
│       ├── 034_pda_prefs.sql
│       ├── 035_forecast_predictions.sql
│       ├── 036_restock_pre_observed_at.sql
│       ├── 037_resolve_against_midpoint.sql
│       ├── 038_forecast_accuracy_by_model.sql
│       ├── 039_cron_snapshot_yata.sql
│       ├── 040_pda_prefs_travel_capacity.sql
│       ├── 041_get_latest_yata_snapshots.sql
│       ├── 042_grant_latest_snapshots_to_service_role.sql
│       ├── 043_push_alerts.sql
│       └── 044_cron_send_alerts.sql
├── .env
├── vite.config.js
└── .github/
    └── workflows/
        └── deploy.yml
```

-----

## PDA Userscript (`public/valigia-ingest.user.js`)

A single userscript that runs inside Torn PDA across four page types. PDA
substitutes `###PDA-APIKEY###` with the installed user's Torn key at
runtime; the script refuses to run if that placeholder is still literal
(i.e. outside PDA).

The script serves the same file both as the install source and as its own
auto-update source (`@updateURL`/`@downloadURL` point at
`valigia.girovagabondo.com/valigia-ingest.user.js`), so bumping the
`@version` header and deploying is enough to push updates to every
installed PDA.

### GiroVagabondo Suite handshake (0.57.7)

The Suite userscript (`https://girovagabondo.com/pda/suite.user.js`, repo
`https://github.com/drumorgan/girovagabondo-pda`) will carry Valigia's PDA
features as one of its modules. Rule: **while this standalone script is
installed, it wins.** It sets `<html data-valigia-standalone="<version>">`
synchronously at the top of the IIFE (before any await), and the Suite's
Valigia module stays off whenever that attribute is present, telling the
player in its panel to remove the standalone script to let the Suite take
over.

Since Dec 2026 the website's **PDA overlay** install walkthrough
(`src/pda-install-modal.js`) hands out the **Suite** script URL
(`https://girovagabondo.com/pda/suite.user.js`), not this file, and tells
existing players to swap. This file is still served and still auto-updates
for everyone who has it. Any change made here reaches Suite users only after
`npm run sync-valigia` + a version bump in the girovagabondo-pda repo. Inside
the Suite, the V button is not mounted (the overlays switch is in the GV
panel and writes the same `pda_prefs.show_indicators`). Don't move the attribute below an `await` or into `dispatch()`: the
two scripts start at the same time and PDA doesn't guarantee their order.

### Runners (`dispatch()` routes by URL)

| Page match | Runner | Writes to | Via |
|---|---|---|---|
| `page.php?sid=travel*` | `runTravel()` | `abroad_prices` + overlay | `ingest-travel-shop` edge fn (key-validated upsert) |
| `page.php?sid=ItemMarket*` | `runItemMarket()` | `sell_prices` | Direct PostgREST anon upsert |
| `bazaar.php*` | `runBazaar()` | `bazaar_prices` | Direct PostgREST anon upsert |
| `item.php*` | `runItemPage()` | localStorage only (private) | Reads `te_buy_prices` via anon SELECT |

The Items-page runner is a pure-read surface: it scrapes the current category's inventory rows (name + quantity) and queries `te_buy_prices` for the highest buy-offer per item_id. A green collapsed **Best Sell Opportunities bar** at the top of the page summarises the rows sorted by total trader-pays. A MutationObserver re-runs the scrape whenever Torn swaps the items list (category tab clicks, search filtering) so the bar is always scoped to what's visible right now — just-sold items drop off as soon as the player revisits the category, and switching tabs replaces the list rather than accumulating. Inventory never leaves the player's own browser — this is the workaround for Torn having deprecated the v1 `user/?selections=inventory` selection. Earlier versions (≤0.8.4) accumulated all visited tabs into a 24-hour `localStorage` cache, which made sold items linger and mixed categories together.

The travel runner also paints a per-row overlay (`Market Price · $margin ·
margin%`) with a green BEST badge on the highest-margin in-stock row.
Since 0.56.1 the overlay, picker Best Run board and in-flight strip all
price the return leg via `bestTornSale()`: Item Market × 0.95 vs the
catalog's fixed city-shop `sell_price` (Nikeh Performance, Bits 'n'
Bobs…, cached in the item catalog as `meta.sell`, catalog key v3),
whichever nets more — labelled **Store** when the city shop wins. Mirrors
the web app's market/store branches of `pickSellVenue()`.

Shop rows for the picker surfaces come from `fetchYataAll()` (0.56.2),
layered for speed: a ≤2 min cached YATA payload shared by the board and
every country tap → live YATA with a 6 s timeout (5 min backoff after a
failure, recorded in localStorage) → last good YATA payload ≤3 h old →
our server mirror via the `get_latest_yata_snapshots()` RPC. Live YATA has been
failing inside PDA (works from the web app and the server cron), so
`fetchYataLive()` records WHY (HTTP status + body snippet / timeout / bad
JSON / empty export, with elapsed time) in localStorage and the board's
"Shop prices: Valigia backup — YATA: …" note shows it (0.56.9) — read it
off a screenshot before changing transport. Sell prices in the userscript come from
`loadSellTable()` (0.57.3): the whole `sell_prices` table in plain paged
reads, memoised 2 min and shared by board / detail bar / overlay. Per-id
`in.(…)` reads came back empty inside PDA (board footer showed "market
prices 0"), so they're only the fallback now. Outbound exports under
`MIN_EXPORT_PROFIT_PER_RUN` ($50k/run, calculator.js + userscript mirror)
are hidden everywhere. Concurrent
callers share one in-flight request. The home-picker phase poll exits as
soon as "Select Destination and Traveling Method" is on screen instead of
waiting out `TRAVEL_PHASE_TIMEOUT_MS`.

On the travel HOME screen (destination picker), two surfaces carry
**"leave in ~Xm"** departure timing (since 0.53.0): the per-country
detail bar (tap a country → each out-of-stock item's refill ETA now
appends `· leave in ~Xm`, or `· leave now` when the refill lands during
the flight). The IN-FLIGHT "Arriving Soon" strip must never say "leave
in" (the player is already airborne): an empty shelf that refills within
`INFLIGHT_MAX_WAIT_AFTER_LANDING_MINS` (60) of landing shows `refill ~Xm
after landing → qty`; later refills are dropped (0.57.4). Flight time uses `FLIGHT_MINS ×
getFlightMultiplier()`. The userscript's restock estimators are a
v3-lite port of forecast-math.js: tick attribution via
`pre_observed_at` censoring windows, 24 h gap cap + adaptive
missed-cycle trim (the old 120-min cap deleted slow shelves' cadence),
tick-snapped predictions, overdue → next tick. No confidence/MAE
machinery — overlays surface the number, the web app owns the nuance.
The Item Market and Bazaar runners additionally inject a collapsed
**Watchlist Matches bar** at the top of the page — styled to match the
Valigia web card (green border, triangle expand, one row per hit with
direct deep-links back into Torn). Hidden entirely when the player has
no matches. Abroad venue is skipped in the userscript banner (a per-page
YATA fetch would add latency for a surface where the user is focused on
Market/Bazaar anyway); the web app remains the matching surface for
abroad. The banner resolves `player_id` via one Torn `user/?selections=basic`
call (routed through `GM_xmlhttpRequest` so PDA's webview CORS doesn't
block it), cached in `localStorage` keyed by a hash of the API key so
it survives key rotation.

The Item Market runner also injects a **Lowest Price Found bar** when
the page hash carries a single `itemID=N` (search-by-id or category
drill-down). It reads `bazaar_prices` for that item, picks the cheapest
fresh entry (≤30 min old, aligned with the drip-scrape skip-fresh
window so there's no dead zone where the bar hides data the drip
refuses to refresh; $1 locked listings filtered, plus the
"too good to be true" gate that drops anything under 10% of the Item
Market floor), and shows a single tappable card linking to the bazaar.
Stacks directly below the Watchlist Matches bar when both fire,
otherwise sits at the top alone. Hidden entirely on the catalog landing
view or when the pool has no fresh hit.

The Item Market runner also injects a **Flash Deals bar** — a pool-wide
collapsed banner (gold border, matches the visual language of the
other bars) that surfaces every flippable item the pool currently has
data for. Two flip directions feed into the same sorted list:

1. **Item Market → Trader** — fresh `sell_prices.min_price` floors
   priced below the highest fresh `te_buy_prices` offer.
2. **Bazaar → Trader** — cheapest fresh `bazaar_prices` listing
   priced below the same trader offer.

Each row reads `Buy $X (where) → Sell $Y Trader @handle = +$profit`
with two independent click targets: the buy side opens the buy venue
(Item Market search or the specific bazaar), and the sell side opens
the trader's TornExchange profile (`tornexchange.com/prices/<handle>/`).
Selling to a trader is a direct cash trade (no Item Market 5% fee), so
trader profit math uses the gross trader buy_price as the net keep.
The 5% fee only applies when the planned sell venue is the Item Market
itself, which is the case in the Bazaar Deals bar — see below.

Sorted by absolute profit desc, capped at 15 rows pool-wide. On the
catalog landing view it scans the whole pool; when the player drills
into a single item (`itemID=N` in the hash) it scopes to that item
only and lets up to 5 rows through so both source variants can show
side-by-side when both are flippable. Freshness gates: market floor
≤30 min, bazaar listing ≤30 min (aligned with Lowest Price Found),
trader offer ≤24 h. A $10K minimum profit per unit filters click-cost
noise. Hidden when no opportunities clear the bar. Race-safe stacking:
each bar fights for its own slot, so the final order ends up
Watchlist → Lowest Price Found → Flash Deals regardless of fetch
ordering.

The bazaar runner additionally injects a **Bazaar Deals bar** at the
top of the page (same visual language as the Watchlist Matches bar).
For every scraped listing whose bazaar price is below the current Item
Market net-sell (market × 0.95 to account for the 5% sale fee), the
bar lists the item name, bazaar price, market net-sell, and profit
delta, sorted by margin. Every row deep-links to the Item Market
search for that item so a flip is one tap away. Hidden entirely when
there are zero flippable listings. Earlier versions (0.6.2–0.6.9)
tried a per-row overlay inside each tile but Torn's bazaar DOM varied
too much across layouts — the single top bar is the stable replacement.

Market prices come from the shared `sell_prices` pool first, then —
because that pool only tracks ~200 arbitrage-relevant items and a real
bazaar is full of arbitrary listings — any item missing/stale in the
pool whose cheapest listing clears `MIN_LIVE_FLIP_PRICE` ($10K) is
topped off with a LIVE Torn Item Market fetch via `enrichSellPricesLive()`
(30-min cache, ≤45 fetches/landing, 5-concurrent, results upserted back
to `sell_prices` for the whole community). Without this the bar stayed
hidden on most bazaars because the pool simply didn't know those items'
prices. Respects silent mode (no live spend when indicators are hidden).

The same market map also drives **per-tile price verdicts**
(`paintBazaarPriceVerdicts`): every tile's price is colored GREEN when
buy-here-flip-to-market clears a profit after the 5% fee, RED when it
doesn't, with a compact badge ("▲ +$85K flip" / "mkt $400M") next to
the price and the full math in the tooltip. Tiles ≥ $10K with no market
data get a dim "mkt n/a" so silence is distinguishable from "not
profitable"; sub-$10K tiles are left alone. Runs even when zero deals
clear the bar (painted before the bar's zero-deals early return). This
does NOT repeat the 0.6.x per-tile-overlay mistake: it paints only row
elements the scraper itself located (`lastBazaarTiles`), so there's no
second DOM heuristic to drift out of sync with Torn's markup.

Tile resolution: the bazaar scraper uses `bazaarTileContainer()` (0.54.0)
— the smallest ancestor of the item image containing exactly ONE `$N`
token — NOT the shared `rowContainer()` heuristic. Torn's bazaar grid
packs three tiles per DOM "row" (class*="row"), and rowContainer
resolved to that 3-tile group: the scraper deduped to the LEFTMOST tile
per row (⅓ ingest coverage) and verdicts floated at row edges. Badges
are appended INSIDE the price element (never as grid siblings, which
wrapped outside tiles), and skipped entirely when no compact price node
is found. All display glyphs in userscript strings use \u escapes —
literal UTF-8 has been observed mojibaking through the delivery path.

All three runners use a single shared `rowContainer()` heuristic that
tolerates Torn's migration from `<table>` to div-based layouts.

### Indicator toggle (silent mode)

The **Show indicators** (default) / **Hide indicators** choice can be set
from either surface — they both write the same `pda_prefs.show_indicators`
flag:

- **Website** — the PDA overlay modal (header "PDA overlay" button),
  "Overlay display" toggle.
- **In-game "V" button** — a small fixed gold pill anchored to the right
  edge of every Torn page (mounted by `mountOverlayToggle()` in
  `dispatch()`). One tap flips the flag, persists it, and reloads so all
  paint sites re-read the new state. Lit gold = overlays ON; dim inverse =
  overlays OFF. The button is deliberately NOT gated by `indicatorsHidden`
  — it has to stay reachable in silent mode, since it's the only way back.
  The optimistic flip writes the 60 s localStorage cache up front so the
  reload lands in the new state instantly; a failed write rolls the flip
  back and flashes the pill red (toasts self-suppress in silent mode, so
  the pill is the failure surface).

Hidden means every visual surface the userscript paints — travel overlay
cells, all top-of-page bars, the stakeout badge, toasts, the
parse-mismatch panel — is suppressed (except the "V" button itself),
while every scrape/ingest path (travel, Item Market, bazaar, points rate,
drip-scrape, stakeout auto-rescrape) keeps contributing to the shared
pool. Pure-read UI runners (Items page, Museum) become no-ops. The DEBUG
panel is intentionally NOT gated — it's an explicit opt-in diagnostic.

The preference lives in `pda_prefs` because the website
(valigia.girovagabondo.com) and the userscript (torn.com) can't share
localStorage. Writes go through the `pda-prefs` edge function, which
resolves `player_id` from either auth path: the website sends
`player_id + session_token` (same gate as `watchlist`), while the
userscript's "V" button sends a raw Torn `api_key` validated against
`user/?selections=basic` (the userscript holds the key but no session
token — same trust model as `ingest-travel-shop`). The userscript polls
the row with an anon SELECT in `refreshIndicatorPref()` at the top of
every `dispatch()`, cached in localStorage for 60 s, defaulting to "show"
on any failure.

### Drip-scrape (background bazaar pool maintenance)

On every dispatch *except* the bazaar runner, the userscript fires one
v2 `market/{id}/bazaar` discovery call against a stale-but-valuable
item picked from the shared pool. Per-user throttle gate
(`localStorage`, 60 s) caps each user's drip spend at ~1 Torn API call
per minute — well under 1% of the 100/min key budget. Distributed
across the userbase this keeps the pool fresh for high-value items
without any third-party data dependency.

Candidate selection: top 30 items from `sell_prices` by market value
(>= $10K floor), cross-referenced against the freshest `bazaar_prices`
entry for each. Items whose freshest bazaar entry is younger than 30
min are filtered out — the pool already knows those well. The remaining
list is cached in `localStorage` for 10 min so most page visits skip
the two PostgREST reads entirely. Picker scores by
`price × log(age_hours + 1) × jitter`, takes top 5, picks one randomly
— concentrated effort on valuable stale items, but spread enough that
many simultaneous users don't all converge on the same item id.

Skipped on the bazaar runner because that runner already writes heavily
to `bazaar_prices` via DOM scraping, and a drip in parallel would just
race the main upsert against the per-endpoint rate limiter
(`ingest_rate_check`, 500 ms). Silent on success; errors swallowed so
the dispatcher's main flow is never disrupted. Set `DEBUG = true` in
the script to see drip activity in the on-page panel.

### Why direct anon upserts for sell / bazaar, but an edge function for travel?

- `sell_prices` and `bazaar_prices` already have anon `INSERT`/`UPDATE`
  RLS policies — the web app writes to them the same way. The userscript
  reuses that existing trust surface, avoiding a Torn API key-validation
  round-trip per page load.
- `abroad_prices` has no anon-write policy by design: it's the only
  table where the row carries `observer_player_id`, and that attribution
  is only meaningful if the edge function validates the submitting key
  against `user/?selections=basic` before writing. Service-role writes
  only, via `ingest-travel-shop`.

### Known limitations

- DOMContentLoaded runs `dispatch()` once on landing. A `hashchange`
  listener re-fires it when the user navigates between items in the
  Item Market's hash-routed SPA (`#/market/view=category&itemID=…`).
  A `lastDispatchedUrl` guard + 400ms debounce collapse rapid nav
  bursts into one scrape. History-API nav (`pushState`/`replaceState`)
  without a hash change is not covered — Torn doesn't currently use
  it on these pages, so it's a hypothetical gap rather than an
  observed one.
- The Item Market and Bazaar scrapers don't yet compute miss-count
  deltas for items that *used* to be in the scraped view but aren't
  anymore. The web-app scanner's next live check handles those.
- DOM scraping is inherently fragile. Every runner supports a `DEBUG`
  flag that draws an on-page debug panel — essential on iPad where
  DevTools aren't available.

-----

## Known Gotchas

1. **African Violet in UAE and South Africa.** Same item ID, two rows in
   `abroad-items.js`. YATA's per-country prices are the source of truth.
1. **Xanax in Japan and South Africa.** Same item ID (206), two rows.
1. **`Promise.allSettled` for market calls** — some items will have no
   listings. Treat rejected or empty responses as "no listings" and
   display accordingly rather than erroring.
1. **Plushies/flowers post-Aug 2024** are traded for Points, not direct
   cash. The item market price still reflects real trade value — use it
   as-is. Do not attempt Points conversion.
1. **Bazaar "too good to be true" listings** — anything with >90%
   savings vs. market is likely a locked/troll listing. Filtered out
   before claiming the Best Run card.
1. **FTP deploy:** Do NOT exclude `assets/` from FTP sync. Silent failure
   if omitted — confirmed gotcha from Yoink Adventures.
1. **Supabase anon key in client:** Intentional and safe. `sell_prices`,
   `bazaar_prices`, and `community_stats` are public community data with
   no PII. `player_secrets` is RLS-locked to service role only.
1. **`log-sync.js` is a legacy name.** It fetches YATA abroad prices,
   not Torn logs. Kept for stability; don't rename without a migration.

-----

## Current State (April 2026)

### What's Working
- **Auth** — AES-256-GCM encrypted API keys, auto-login across sessions
- **Buy prices** — Live from YATA, no key needed
- **Sell prices** — Supabase-backed cache (~200 items), ~15 refreshes
  per visit, shared across all users
- **Profit calculations** — Margin $/%, Run Cost, Profit/Run, Profit/hr,
  stock-limited effective slots
- **Sorting + filters** — Column sort, destination dropdown, category
  chips, negative margins dimmed, "no listings" separated
- **Travel perks** — Auto-detects slots + airstrip (faction perks need
  manual override)
- **Bazaar scanner** — Crowd-sourced pool, discover/check/prune cycle,
  dynamic watchlist extension, weighted-random deal selection, runners-up
  list under top pick
- **Best Run Right Now** — Travel-only card (bazaar deals stopped
  competing here — their 5-min profit/hr math inflated unrealizably at
  size; they live in the Watchlist/scan surfaces instead). Headlines the
  best full-capacity **destination plan** via `planDestinationRun()` in
  calculator.js: slots are filled greedily by margin-per-item across
  every positive-margin shelf at each destination, so a stock-limited
  top shelf gets topped up with the next-best items in the same shop
  ("29 slots: 12× Xanax + 17× Vicodin"), and destinations are ranked by
  the PLAN's profit/hr. Single-winner destinations degenerate to the
  old per-row math exactly.
- **PDA userscript** — Three-runner ingest pipeline: travel shop scrapes
  (first-party `abroad_prices`), Item Market listings scrapes (direct
  `sell_prices` refresh), and bazaar page scrapes (direct
  `bazaar_prices` pool contribution). Travel page also gets an in-game
  per-row profit overlay.
- **Watchlist alerts** — Per-player price-drop watchlist scoped to one or
  more venues (Item Market, crowd-sourced bazaars, first-party abroad
  scrapes). On login the dashboard cross-references every alert against
  the three price pools. Hits live on the dedicated **Watchlist** tab
  (add-alert form + full match list); the tab nav badge surfaces the
  current match count so users know to look without cluttering the
  Travel view. Writes flow through the session-gated `watchlist` edge
  function; reads are public. Price-drop matches still only appear on
  page load (no push for those yet).
- **Departure push alerts — BUILT BUT DORMANT (user opted out).** The
  owner wants departure timing in-page only (see the PDA travel-picker
  "leave in ~Xm" surfaces above), not device notifications. The full
  Web Push stack exists in the repo but is NOT surfaced or deployed:
  `src/push.js` (unreferenced → not bundled), `public/sw.js` +
  `manifest.webmanifest` + icons (inert unless the user installs the
  PWA), the `push-alerts` + `cron-send-alerts` edge functions (never
  deployed), and migrations 043 (tables exist, empty) / 044 (cron —
  never run). The Watchlist tab card and the 🔔 tap-to-arm hints were
  removed after shipping. To resurrect: re-add the UI surfaces (git
  history, PR #575), then follow PR #575's four deploy steps (VAPID
  secrets, deploy both functions, Vault URL, migration 044). Do NOT
  re-surface this without the owner asking.
- **Sell tab (TornExchange)** — Submit any TornExchange trader page
  (full URL or bare handle) and the `ingest-te-trader` edge function
  scrapes their standing buy-offers with a desktop UA. Prices land in
  `te_buy_prices`; the submitting player is attributed via
  `te_traders.submitted_by`. The web tab itself is submit-only: it
  renders the trader submit form plus the "Traders in the pool" list
  with per-trader Refresh buttons. **Inventory matching lives in the
  PDA userscript** (`item.php` runner — see "PDA Userscript" below) —
  Torn deprecated v1 `user/?selections=inventory` and the v2 path
  rejects our shape with "Incorrect category", so the web can't read
  inventory directly. On login, if the player's Torn name or id
  matches a known trader, the backend opportunistically re-scrapes
  their own page (subject to a 15-minute staleness gate) so the pool
  stays fresh for every other Valigia user. The scraper tries three
  parsing strategies (embedded JSON hydration → `<table>` rows →
  loose tag scan) and echoes a `debug_sample` of raw HTML on failure
  for remote iteration. Rate-limited to one scrape per submitter per
  10 s via `ingest_rate_check`.

  **Daily pool refresh** — Torn's price update happens at midnight Torn
  Time (= 00:00 UTC); traders typically rebalance their buy offers in
  the minutes after. Migration 031 schedules a `pg_cron` job at 00:05
  UTC that fires `pg_net.http_post` against the `cron-refresh-traders`
  edge function, which walks every `te_traders` row sequentially with a
  ~2-3 s jittered delay and re-scrapes each TornExchange page (initial
  500 ms cadence tripped TE's web-tier 429 throttle; 2-3 s is the
  empirical floor that keeps the run under their limit). On HTTP 429
  the function sleeps 15-30 s and retries once; persistent 429s skip
  the trader without bumping `consecutive_fails` so a transient TE
  outage doesn't quarantine the whole pool. The
  secret + target URL live in **Supabase Vault** (`vault.secrets`),
  read at cron-runtime via `vault.decrypted_secrets`; using custom
  `ALTER DATABASE SET` GUCs is rejected by the Supabase SQL Editor
  role. The cron path uses `CRON_SECRET` for auth (no player session)
  and a baked-in `SERVICE_TORN_API_KEY` for the items catalog lookup.
  Pages with `consecutive_fails ≥ 3` get a 24 h cooldown so dead
  handles don't burn the budget every night; sending
  `{"force": true}` in the POST body bypasses the cooldown for manual
  debugging. The per-trader on-demand REFRESH button still works
  exactly as before — the cron is purely additive.

### Known Limitations
- **Slots** — Auto-detect misses faction perks; user overrides manually.
- **"No listings" items** — Genuinely untradeable collector items;
  re-checked hourly.
- **Category mapping** — Static lookup from `abroad-items.js`. Items not
  in the list show as "other" and are hidden by category filters.

### Supabase Tables (Active)
- `player_secrets` — Encrypted API keys
- `sell_prices` — Cached item market sell prices (web app + PDA Item Market runner)
- `bazaar_prices` — Crowd-sourced bazaar pool with miss-count hygiene (web app + PDA Bazaar runner)
- `abroad_prices` — First-party travel-shop scrapes from PDA (service-role writes via ingest-travel-shop)
- `yata_snapshots` — YATA abroad-price history (fallback data source)
- `community_stats` — Single-row spin counter
- `te_traders` + `te_buy_prices` — TornExchange trader pool (service-role writes via ingest-te-trader)
- `watchlist_alerts` — Per-player price-drop alerts (service-role writes via `watchlist` edge fn)

-----

## Competitive Research: DroqsDB

DroqsDB (droqsdb.com) is a similar Torn travel arbitrage tool with a
Tampermonkey userscript that scrapes live shop data from Torn's travel
pages.

### Features Valigia Has Adopted
- Destination filter dropdown
- Category filter chips (Drugs / Plushies / Flowers)
- Stock quantity display (from YATA)
- Run Cost column (buy price × effective slots)
- Flight type dropdown (Standard / Airstrip)
- **"Best Run Right Now" summary card** — now unified across travel
  AND verified bazaar deals

### Features to Consider Next (Medium Effort)
- **TCS (Torn City Shops) sell venue** — DroqsDB supports Item Market,
  Bazaar, and TCS. We have Item Market + Bazaar-as-buy; TCS-as-sell
  would be a third profit math path.
- **More flight types** — WLT and Business class. Need confirmed
  multipliers before implementing.

### Features to Consider Later (High Effort)
- **Stock-aware recommendations** — Filter out items likely to be out
  of stock on arrival. Requires restock timing data.
- **Historical price trends** — Track sell price changes over time.
  DroqsDB has 30-day charts.
- **DroqsDB public API** — Their `/api/public/v1` exposes stock levels
  and restock estimates. Could supplement YATA.

### What NOT to Copy
- Restock timing predictions — requires significant data infrastructure.
- Draggable floating panel UX — overcomplicated for a standalone app.

*(Historical note: "userscript architecture" used to be on this list. It's
not anymore — we ship `public/valigia-ingest.user.js`, a Torn PDA userscript
that scrapes three page types and pushes to the same Supabase tables the
web app uses. Web app + userscript both benefit from the shared pool.)*
