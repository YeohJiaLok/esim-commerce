# eSIM Commerce: listings, orders, refunds and profit across Website, Shopee and Lazada

A TypeScript backend that sells an upstream provider's eSIMs on three channels. It groups the provider's 570 products into listings that fit each channel's limits, prices them per channel, buys one eSIM per unit sold (without ever buying twice), delivers the QR code, handles refunds, and reports profit per order from each channel's own settlement figures.

```
npm run listings                # print the listing grouping for every channel (no database needed)
npm run setup                   # build, migrate, seed, then a narrated walkthrough of every scenario in the brief
npm test                        # 146 tests: unit, property-based, integration, concurrency (real Postgres)
npm run test:e2e                # 11 browser tests: clicks through the console, checks what was saved
npm run test:stress             # 1,000 orders x2 on 4 app instances: exactly one eSIM per unit
```

Then open **http://localhost:3000/console** (the back-office console: listing grouping visualiser, profit, refunds, safeguards) and **http://localhost:3000/docs** (interactive API reference).

**Contents**
1. [Quick start](#1-quick-start)
2. [Stack and why](#2-stack-and-why)
3. [Listing grouping](#3-listing-grouping) (requirement 1)
4. [Database structure](#4-database-structure)
5. [Pricing](#5-pricing) (requirement 2)
6. [Orders: intake, purchase, delivery, idempotency](#6-orders) (requirement 3)
7. [Refunds](#7-refunds) (requirement 4)
8. [Profit per order](#8-profit-per-order) (requirement 5)
9. [Reports](#9-reports) (requirement 6)
10. [Beyond the brief](#10-beyond-the-brief): console, money-leak safeguards, proof, operations
11. [API](#11-api)
12. [Tests](#12-tests)
13. [Assumptions](#13-assumptions)
14. [What I would do next](#14-what-i-would-do-next)

---

## 1. Quick start

Requirements: Node.js ≥ 22.12 and PostgreSQL ≥ 14. The included `docker-compose.yml` is just a convenient way to get PostgreSQL; the app itself runs with plain Node.

```bash
cp .env.example .env              # defaults work as-is with docker compose
docker compose up -d              # PostgreSQL 18 on :5432 (creates "esim" and "esim_test")
npm ci
npm run setup                     # prisma generate + build + migrate deploy + seed + demo data (first run)
npm start                         # API on http://localhost:3000, console on /console, docs on /docs
npm run demo                      # optional: run the walkthrough again (adds another day of orders)
```

Without Docker: create the databases `esim` and `esim_test` in any PostgreSQL, then point `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` at them.

The console never asks for a key. With `NODE_ENV=development` (the `.env.example` default) the server hands `ADMIN_API_KEY` to the page, so it connects on open. In any other environment the key is never put in the page, and the console only explains how to run it locally. The admin API itself always requires the key.

`npm run setup` is idempotent; re-running it changes nothing. On a fresh database it ends by running the demo (§10.1), so the console opens on a realistic trading day: orders on every channel, refunds, payouts and a few problems to fix. The seed loads `data/provider-products.json` (the pack's catalogue) through the same code path as a live provider sync. It then builds the listings for all three channels and, in mock mode, "publishes" the Shopee/Lazada listings to the in-process fake marketplaces so they have item and model ids.

| Variable | Purpose |
|---|---|
| `DATABASE_URL`, `TEST_DATABASE_URL` | App and integration-test databases |
| `ADMIN_API_KEY`, `WEBSITE_API_KEY` | `x-api-key` for `/admin/*` and `/website/*` |
| `DEFAULT_MARKUP`, `DEFAULT_USD_TO_MYR` | First pricing rule (1.5, 4.00). Change later via `POST /admin/pricing/rules` |
| `INTEGRATION_MODE` | `mock` (default): provider, Shopee and Lazada are simulated in-process. `live`: real HTTP clients |
| `PROVIDER_*`, `SHOPEE_*`, `LAZADA_*` | Credentials, base URLs, webhook secrets |
| `PROVIDER_SIGN_ARRAY_MODE` | How arrays are flattened when verifying provider webhooks (§3 of [provider notes](#provider-webhook-signature)) |
| `SHOPEE_ESTIMATED_FEE_PCT`, `LAZADA_ESTIMATED_FEE_PCT`, `WEBSITE_GATEWAY_FEE_PCT` | Fee estimates used until the real settlement arrives, and for the break-even guardrail |
| `MIN_MARGIN_PCT` | Pricing guardrail: the minimum % a price must keep after fees and cost (default 0 = break-even) |
| `PROVIDER_LOW_BALANCE_USD`, `PROVIDER_RESUME_MIN_BALANCE_USD` | Low-balance warning threshold (200); balance at which paused purchasing resumes by itself (20) |
| `RECONCILE_LOOKBACK_HOURS`, `STALE_PROVIDER_CREDIT_DAYS` | Window of the daily provider reconciliation (48 h, overlapping); when a pending provider credit is flagged (14 days) |
| `METRICS_TOKEN` | Optional bearer token for `GET /metrics` |

All configuration is validated at boot with Zod. A bad value stops the process, with every problem listed.

## 2. Stack and why

| Choice | Why |
|---|---|
| **TypeScript (strict, ESM)**, Node 22+ | Required JS/TS. `strict` + `noUncheckedIndexedAccess`: in money and mapping code, an unchecked `undefined` is a wrong number. |
| **NestJS 12** | Modules and dependency injection fit this domain: each external system (provider, Shopee, Lazada) sits behind an interface with a live and a mock implementation, chosen in one factory. Tests boot the *real* application with the fakes swapped in. |
| **PostgreSQL** | Partial unique indexes, `FOR UPDATE SKIP LOCKED`, `timestamptz`, check constraints and `numeric`. The duplicate-purchase guarantees below lean on these. |
| **Prisma 7** (required) with `@prisma/adapter-pg` | Typed schema and migrations. Raw SQL is used only where Prisma cannot express something (partial indexes, the job queue claim, reporting aggregates). |
| **Postgres job queue** (no Redis/BullMQ) | Every job is the consequence of a DB change ("this unit must be bought"). The job is inserted in the *same transaction* as that change (transactional outbox), so a change can't commit without its job, and a job can't exist for a change that rolled back. One less moving part to run. |
| **Zod** | Request and config validation, and parsing of the provider catalogue. |
| **decimal.js** (via Prisma `Decimal`) | All money is decimal; floats never touch a price. |
| **pino** (nestjs-pino) | Structured logs, with API keys and auth headers redacted. |
| **Vitest + SWC**, supertest | Fast tests. SWC because Nest's DI needs decorator metadata, which esbuild does not emit. |
| **fast-check** | Property-based tests: hundreds of random grids, catalogues, amounts and webhook bodies per run, shrunk to a minimal case on failure. |
| **prom-client** | Prometheus metrics, on a per-instance registry. |
| **swagger-ui-dist** | The API reference page, served locally (no CDN). Its install-time analytics script is denied in `allowScripts`. |
| **No frontend framework** | The console is one static HTML file with no build step and no dependencies. It talks to the same admin API as everything else. |

## 3. Listing grouping

> Source: [`src/catalogue/grouping/`](src/catalogue/grouping/). These are pure functions with no database. `npm run listings` prints the tables below, and [`docs/LISTINGS.md`](docs/LISTINGS.md) lists every SKU of every listing (`npm run listings:doc` regenerates it).

### What the catalogue actually contains

I profiled all 570 products before designing anything. They form a regular grid, with a few traps:

| Destination | Day passes (`DAILY_PACK`) | Data plans (`DATA_PACK`) |
|---|---|---|
| China, Thailand, Singapore, Vietnam | 1GB / 2GB / 3GB / Unlimited per day × 15 durations (1–10, 12, 15, 20, 25, 30) = 60 each | 1, 3, 5, 10, 20, 30, 50 GB × 3, 5, 7, 10, 15, 30 days = 42 each |
| Hong Kong & Macau | 1GB / 2GB / 3GB / **100GB** per day × **every** duration 1–30 = 120 | 42 |

- **The price spread is far beyond Shopee's 7× limit.** Within one destination and type, the most expensive product costs 55–80× the cheapest (day passes) and 20–33× (data plans). Price grows along *both* axes: allowance and days.
- **Hong Kong's day pass is "100GB/Day" where the others say "Unlimited".** I display it as 100GB/Day (calling a capped plan "Unlimited" would misdescribe it), but group it with the unlimited class (see below).
- **One price inversion:** China data 1GB costs USD 1.46 for 5 days and USD 1.40 for 7 days.
- **Thailand and Singapore have identical prices on all 102 products.** That's harmless, but it's why grouping rules are per destination, never hard-coded.
- **Fields the spec lists are absent from every product:** `cardType`, `periodType`, `limitSpeed`, `mccList`, `lastModifiedTime`. The schema keeps them nullable, and sync doesn't fail on them.

### The method

1. **Curate** per channel, and give every dropped product a reason ([`curation.ts`](src/catalogue/grouping/curation.ts)).
2. **Bucket** by destination × type, the grouping key from the brief. A listing never mixes destinations or types.
3. **Partition** each bucket ([`partition.ts`](src/catalogue/grouping/partition.ts)). A bucket is a 2-D grid (allowance × days). A listing is a *rectangle*: a contiguous run of allowances × a contiguous run of durations. Contiguity makes a listing read naturally ("1–3GB/day, 4–10 days") and keeps the price range tight, because price rises along both axes. The partition is solved **exactly** by dynamic programming: split the allowance axis into contiguous groups, and within each group split the days axis into contiguous ranges, minimising the number of listings subject to the channel's SKU and price-ratio limits. Both orientations are tried. Ties are broken by:
   1. fewer listings that mix *unlimited-class* day passes (no cap, or ≥ 50 GB/day) with capped ones, since they are different propositions and read better apart;
   2. the smaller worst price ratio, which leaves the most headroom for admin overrides on Shopee.
4. **Build** listings: Tier 1 *Data*, Tier 2 *Days*. A single-allowance listing (e.g. Unlimited) uses one tier, *Days*, with the allowance in the title. Titles, a deterministic `groupKey`, and a stable seller SKU per product (`ES-CN-D-1GB-4D`, `ES-HKMO-P-10GB-7D`) are generated. The SKU is the same on every channel and is how marketplace orders map back to products. (The provider's `productCode` contains `/`, which marketplaces reject in SKUs.)
5. **Validate** every listing against the channel policy, and check every product is listed exactly once or dropped with a reason. The same validator runs in the unit tests and before `applyPlan` writes anything.

Limits are **data**, not code ([`policies.ts`](src/catalogue/grouping/policies.ts)). If Shopee changes its limit to 60 SKUs or 8×, it's a one-line change.

### Dropped products (and why)

| Channel | Dropped | Reason |
|---|---|---|
| All | 1: China 1GB **5 days** data plan (USD 1.46) | Dominated: the 7-day 1GB plan costs USD 1.40. No informed buyer picks it, and listing it looks like a pricing error. The rule is general ("another product of the same destination/type gives ≥ data, ≥ days for ≤ cost"); this is the only product it catches. |
| Shopee, Lazada | 60: Hong Kong day passes for 11, 13, 14, 16–19, 21–24, 26–29 days | Trimmed to the 15 standard durations every other destination offers. I compared both options: keeping all 30 durations costs **no** extra Shopee listings (34 either way) and **one** extra Lazada listing (11 vs 10), but forces Shopee into odd shapes ("1GB/2GB per day, 8–30 days" + "3GB/100GB per day, 8–30 days", each with 23 duration options). Trimming gives Hong Kong the same listing shapes as every other country. A buyer on a 13-day trip buys the 15-day pass. |
| Website | Hong Kong keeps all 30 durations | The website has no SKU limit and a two-dropdown selector handles 30 options. Exact-length day passes save the buyer money. |

### Shopee MY: 34 listings, 509 SKUs (limits: 2 tiers, ≤ 50 SKUs, highest/lowest ≤ 7×)

Largest listing 24 SKUs; worst ratio 6.90×. Prices use the default rule (cost × 1.5 × 4.00 MYR/USD).

| # | Listing | Tier 1 | Tier 2 | SKUs | Price range (MYR) | Ratio |
|---|---|---|---|---|---|---|
| 1 | China eSIM Day Pass 1GB/2GB/3GB per Day, 1-3 Days | Data: 1GB/Day, 2GB/Day, 3GB/Day | Days: 1, 2, 3 | 9 | 6.60 - 29.64 | 4.49x |
| 2 | China eSIM Day Pass 1GB/2GB/3GB per Day, 4-10 Days | Data: 1GB/Day, 2GB/Day, 3GB/Day | Days: 4–10 | 21 | 17.28 - 92.88 | 5.38x |
| 3 | China eSIM Day Pass 1GB/2GB/3GB per Day, 12-30 Days | Data: 1GB/Day, 2GB/Day, 3GB/Day | Days: 12, 15, 20, 25, 30 | 15 | 47.04 - 276.00 | 5.87x |
| 4 | China eSIM Day Pass Unlimited Data, 1-5 Days | Days: 1–5 | - | 5 | 20.52 - 91.44 | 4.46x |
| 5 | China eSIM Day Pass Unlimited Data, 6-30 Days | Days: 6–10, 12, 15, 20, 25, 30 | - | 10 | 109.68 - 526.56 | 4.80x |
| 6 | China eSIM Data Plan 1GB-5GB, 3-30 Days | Data: 1GB, 3GB, 5GB | Days: 3, 5, 7, 10, 15, 30 | 17 | 7.32 - 31.44 | 4.30x |
| 7 | China eSIM Data Plan 10GB-50GB, 3-30 Days | Data: 10GB, 20GB, 30GB, 50GB | Days: 3, 5, 7, 10, 15, 30 | 24 | 43.92 - 230.40 | 5.25x |
| 8 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/100GB per Day, 1-3 Days | Data: 1GB, 2GB, 3GB, 100GB /Day | Days: 1, 2, 3 | 12 | 6.72 - 40.32 | 6.00x |
| 9 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/100GB per Day, 4-8 Days | Data: 1GB, 2GB, 3GB, 100GB /Day | Days: 4–8 | 20 | 14.88 - 102.60 | 6.90x |
| 10 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/100GB per Day, 9-15 Days | Data: 1GB, 2GB, 3GB, 100GB /Day | Days: 9, 10, 12, 15 | 16 | 28.92 - 188.52 | 6.52x |
| 11 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/100GB per Day, 20-30 Days | Data: 1GB, 2GB, 3GB, 100GB /Day | Days: 20, 25, 30 | 12 | 62.04 - 372.36 | 6.00x |
| 12 | Hong Kong & Macau eSIM Data Plan 1GB-5GB, 3-30 Days | Data: 1GB, 3GB, 5GB | Days: 3, 5, 7, 10, 15, 30 | 18 | 5.16 - 26.88 | 5.21x |
| 13 | Hong Kong & Macau eSIM Data Plan 10GB-50GB, 3-30 Days | Data: 10GB, 20GB, 30GB, 50GB | Days: 3, 5, 7, 10, 15, 30 | 24 | 30.00 - 165.48 | 5.52x |
| 14 | Singapore eSIM Day Pass 1GB/2GB/3GB per Day, 1-3 Days | Data: 1GB/Day, 2GB/Day, 3GB/Day | Days: 1, 2, 3 | 9 | 4.68 - 25.08 | 5.36x |
| 15 | Singapore eSIM Day Pass 1GB/2GB/3GB per Day, 4-10 Days | Data: 1GB/Day, 2GB/Day, 3GB/Day | Days: 4–10 | 21 | 15.36 - 81.12 | 5.28x |
| 16 | Singapore eSIM Day Pass 1GB/2GB/3GB per Day, 12-30 Days | Data: 1GB/Day, 2GB/Day, 3GB/Day | Days: 12, 15, 20, 25, 30 | 15 | 41.28 - 235.80 | 5.71x |
| 17 | Singapore eSIM Day Pass Unlimited Data, 1-6 Days | Days: 1–6 | - | 6 | 16.20 - 73.68 | 4.55x |
| 18 | Singapore eSIM Day Pass Unlimited Data, 7-30 Days | Days: 7–10, 12, 15, 20, 25, 30 | - | 9 | 86.04 - 368.52 | 4.28x |
| 19 | Singapore eSIM Data Plan 1GB-10GB, 3-30 Days | Data: 1GB, 3GB, 5GB, 10GB | Days: 3, 5, 7, 10, 15, 30 | 24 | 8.88 - 44.28 | 4.99x |
| 20 | Singapore eSIM Data Plan 20GB-50GB, 3-30 Days | Data: 20GB, 30GB, 50GB | Days: 3, 5, 7, 10, 15, 30 | 18 | 58.92 - 176.88 | 3.00x |
| 21–27 | Thailand: same 7 listings as Singapore (identical catalogue and prices) | | | | | |
| 28 | Vietnam eSIM Day Pass 1GB/2GB/3GB per Day, 1-3 Days | Data: 1GB/Day, 2GB/Day, 3GB/Day | Days: 1, 2, 3 | 9 | 7.20 - 34.08 | 4.73x |
| 29 | Vietnam eSIM Day Pass 1GB/2GB/3GB per Day, 4-10 Days | Data: 1GB/Day, 2GB/Day, 3GB/Day | Days: 4–10 | 21 | 19.68 - 102.36 | 5.20x |
| 30 | Vietnam eSIM Day Pass 1GB/2GB/3GB per Day, 12-30 Days | Data: 1GB/Day, 2GB/Day, 3GB/Day | Days: 12, 15, 20, 25, 30 | 15 | 53.64 - 306.96 | 5.72x |
| 31 | Vietnam eSIM Day Pass Unlimited Data, 1-6 Days | Days: 1–6 | - | 6 | 26.52 - 104.64 | 3.95x |
| 32 | Vietnam eSIM Day Pass Unlimited Data, 7-30 Days | Days: 7–10, 12, 15, 20, 25, 30 | - | 9 | 119.40 - 482.04 | 4.04x |
| 33 | Vietnam eSIM Data Plan 1GB-5GB, 3-30 Days | Data: 1GB, 3GB, 5GB | Days: 3, 5, 7, 10, 15, 30 | 18 | 7.56 - 37.92 | 5.02x |
| 34 | Vietnam eSIM Data Plan 10GB-50GB, 3-30 Days | Data: 10GB, 20GB, 30GB, 50GB | Days: 3, 5, 7, 10, 15, 30 | 24 | 43.92 - 246.36 | 5.61x |

How this compares with the brief's China example: the shape is the same (capped day passes split by duration, unlimited apart, data plans split by size with all durations). The difference is that the solver covers 1–30 days in three ranges rather than the example's single 4–12 band, because it must place *every* product, not only a subset.

### Lazada MY: 10 listings, 509 SKUs (limits: 2 tiers, ≤ 60 SKUs, no price-range limit)

With no price limit, each destination × type fits in one listing: 60 SKUs for a day pass (exactly the limit), 41–42 for a data plan. One page per country and type is the simplest shop for buyers.

| # | Listing | Tier 1 | Tier 2 | SKUs | Price range (MYR) |
|---|---|---|---|---|---|
| 1 | China eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1-30 Days | Data: 1GB, 2GB, 3GB /Day, Unlimited | Days: 15 standard durations | 60 | 6.60 - 526.56 |
| 2 | China eSIM Data Plan 1GB-50GB, 3-30 Days | Data: 1, 3, 5, 10, 20, 30, 50 GB | Days: 3, 5, 7, 10, 15, 30 | 41 | 7.32 - 230.40 |
| 3 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/100GB per Day, 1-30 Days | Data: 1GB, 2GB, 3GB, 100GB /Day | Days: 15 standard durations | 60 | 6.72 - 372.36 |
| 4 | Hong Kong & Macau eSIM Data Plan 1GB-50GB, 3-30 Days | Data: 1–50 GB | Days: 3–30 | 42 | 5.16 - 165.48 |
| 5–10 | Singapore, Thailand, Vietnam: one Day Pass (60) + one Data Plan (42) each | | | | |

### Website: 10 listings, 569 SKUs (no limits)

The same one-listing-per-destination-×-type layout as Lazada, but nothing trimmed: Hong Kong's day pass has all 120 SKUs (30 durations). Only the dominated product is dropped.

### Applying the plan

`POST /admin/listings/apply {channel}` writes the plan as an idempotent upsert: listings are keyed by `(channel, groupKey)` and variations by `(channel, providerProductId)`. When the catalogue changes, variations move to their new listing in one transaction. Listings the plan no longer produces are `ARCHIVED` (kept, because orders reference them), and dropped products are deactivated. `GET /admin/listings/plan?channel=SHOPEE&format=markdown` shows the plan without saving it, and `GET /admin/listings/preview?channel=SHOPEE` says what applying it would change (listings created, changed or archived; SKUs added, moved or removed).

### Editing the grouping

The engine owns the *structure* (which products share a listing, and the tiers). An admin owns what a seller edits in Seller Centre, and the engine never overwrites it:

| Edit | Endpoint | What happens |
|---|---|---|
| Price one SKU | `PUT /admin/variations/:id/price` | Override checked against the listing's price-range limit and break-even (§5); pushed to the marketplace by a job |
| Rename a listing | `PATCH /admin/listings/:id {title}` | Kept in `titleOverride`, so regrouping keeps it; pushed to a published item (Shopee `update_item`, Lazada `UpdateProduct`); `null` restores the generated title |
| Stop / resume selling a SKU | `PUT /admin/variations/:id/on-sale {onSale, reason}` | The SKU keeps its slot, so the marketplace item keeps its tiers; marketplaces get stock 0 (Shopee `update_stock`, Lazada quantity 0); website checkout refuses it; audited with the reason |
| Regroup | `GET /admin/listings/preview` then `POST /admin/listings/apply` · `/publish` | Preview the change, apply it, publish new listings |
| Build a listing by hand | `POST /admin/listings/draft` (dry run) then `POST /admin/listings {channel, productCodes, title?}` | Checked against the same channel policy as the engine (SKU count, 7× price ratio, tiers, title length), plus: at least 2 SKUs, one destination × type, no product already in another pinned listing. The listing is **pinned**: the engine leaves its products alone and regroups only the rest, in the same transaction. Products the engine had dropped (e.g. HK long-stay day passes) can be listed this way |
| Change a pinned listing's SKUs | `PUT /admin/listings/:id/products {productCodes}` | Same checks; the rest of the bucket is regrouped around it |
| Pin / unpin an engine listing | `PUT /admin/listings/:id/pinned {pinned}` | Pin freezes its current SKUs so later regroups keep it as it is; unpin hands them back to the engine |
| Delete a hand-built listing | `DELETE /admin/listings/:id` | Archived (orders keep their reference) and its SKUs go back to the engine. Engine listings can't be deleted, only pinned or unpinned (409) |

Two consequences for items already live on a marketplace are handled, not left to the admin:

- a listing a regroup **replaces** is archived and unlisted from the marketplace by an `UNLIST_LISTING` job (Shopee `unlist_item`, Lazada `DeactivateProduct`), so buyers can't order a SKU we no longer sell through it;
- a listing that keeps its key but whose **SKUs change** is flagged "update on marketplace" (`publishedSkus` records what the marketplace has). The flag clears itself if a later regroup restores the published SKUs.

All of this is in the console (§10.1): click a SKU in the grid, the pencil on a listing, **New listing**, or **Regroup…**.

## 4. Database structure

> Source: [`prisma/schema.prisma`](prisma/schema.prisma) (heavily commented) and [`prisma/migrations`](prisma/migrations).

```mermaid
erDiagram
  Destination ||--o{ ProviderProduct : has
  Destination ||--o{ Listing : has
  ProviderProduct ||--o{ ListingVariation : "sold as (≤1 per channel)"
  Listing ||--o{ ListingVariation : "SKUs"
  ListingVariation ||--o{ PriceChange : history
  Order ||--o{ OrderItem : lines
  OrderItem ||--o{ EsimUnit : "1 per quantity"
  EsimUnit ||--o{ PurchaseAttempt : "provider orders"
  EsimUnit ||--o{ EsimDelivery : sent
  Order ||--o{ Refund : cases
  Refund ||--o{ RefundLine : "1 per eSIM"
  RefundLine }o--|| EsimUnit : refunds
  Order ||--o{ LedgerEntry : money
```

| Layer | Tables | Why it is shaped this way |
|---|---|---|
| Catalogue | `Destination`, `ProviderProduct` | A mirror of the provider, normalised: `allowanceKind` (DAILY_CAPPED / DAILY_UNLIMITED / TOTAL) + `allowanceMb` replace the provider's mix of `dataLimited`/`dataTotal`/`highSpeed`. `raw` keeps the untouched payload. Products are never deleted, only `DISCONTINUED`, because orders reference them. |
| Pricing | `PricingRule` | Append-only rules (markup + USD→MYR), global or per channel; the latest wins. History for free. |
| Listings | `Listing`, `ListingVariation`, `PriceChange` | A listing *belongs to one channel*, because grouping differs per channel. A variation maps to exactly one provider product. `@@unique([channel, providerProductId])` guarantees an incoming order line resolves to one product. `priceOverrideMyr` (admin) and `priceMyr` (effective, materialised) are separate, so "is this overridden?" and "what's the price range?" are simple reads. `pushedPriceMyr` + `priceSyncStatus` track what the marketplace actually has. Admin edits that regrouping must not undo live in their own columns: `Listing.titleOverride`, `ListingVariation.delistedAt`, and for listings built or frozen by hand `Listing.pinned` + `pinnedProducts` (+ `createdBy`). `Listing.publishedSkus` is what the marketplace item was created with, so a changed listing can be flagged. |
| Orders | `Order`, `OrderItem`, `EsimUnit`, `PurchaseAttempt`, `EsimDelivery` | **`EsimUnit` is the centre of the model: one row per physical eSIM.** Quantity 3 means 3 units, each with its own provider order, ICCID, QR code, delivery, refund and cost. `OrderItem` snapshots product, price and cost so later catalogue changes never rewrite history. `PurchaseAttempt` is one provider create *intent* with its idempotency key (see §6). |
| Refunds | `Refund`, `RefundLine` | A refund case per channel event; a line per refunded eSIM, holding **both** `buyerRefundMyr` and `providerCreditUsd` (+ status, ticket, who recorded it). |
| Money | `LedgerEntry` | Append-only, signed, per order, with `kind`, `source` and a unique `sourceRef`. Profit = `SUM(amountMyr)`. See §8. |
| Plumbing | `InboundEvent`, `Job`, `SyncCursor`, `ChannelCredential`, `AuditLog` | Webhook inbox (dedupe), outbox/queue, polling high-water marks, marketplace OAuth tokens, who-changed-what. |
| Safeguards | `ProviderAccountState`, `ReconciliationIssue`, `OpsAlert` | A single-row circuit breaker on the provider account (paused?, last balance, last reconciliation), the discrepancy inbox, unique on `(kind, reference)` so overlapping reconciliation runs never double-report, and the alert history. See §10. |

**Guarantees enforced by the database** (not only by code), some in raw SQL at the end of the migration because Prisma cannot express them:

| Constraint | Protects against |
|---|---|
| `Order (channel, externalOrderId)` unique | The same marketplace order / website reference creating two orders |
| `PurchaseAttempt` partial unique `(unitId) WHERE status <> 'FAILED'` | Two live purchases for one eSIM, even with racing workers |
| `PurchaseAttempt.idempotencyKey` unique | A key reused across units |
| `EsimUnit.iccid`, `providerOrderNo`, `channelOrderNo` unique | One eSIM attached to two units |
| `RefundLine` partial unique `(unitId) WHERE status = 'ACTIVE'` | Refunding the same eSIM twice |
| `Refund (channel, externalRefundId)` unique | Recording the same marketplace return twice |
| `InboundEvent (source, dedupeKey)` unique | Processing the same webhook twice |
| `LedgerEntry.sourceRef` unique | Posting the same money twice |
| `Job` partial unique `(dedupeKey) WHERE status IN (PENDING, RUNNING)` | Duplicate queued work. Jobs that sync current state (price and detail pushes, unlisting, settlement) are marked `rerunRequested` when asked for again while running, so a change made mid-push is never dropped; purchases are never repeated |
| `pg_advisory_xact_lock` per channel | Two regroups, creates or publishes at once (a marketplace item created twice) |
| `ListingVariation` partial unique `(listingId, tier1, tier2) WHERE isActive` | Two SKUs in one tier slot (only among active ones, so a re-plan can move SKUs) |
| `CHECK` constraints | Negative prices, quantities, refunds or credits |

Every timestamp is `timestamptz`. IDs are UUID v7, which are time-ordered: good index locality, and usable as a pagination cursor.

## 5. Pricing

- **Default price** = `netPriceUsd × markup × usdToMyr`, rounded half-up to the sen, with decimals throughout. Example: China 1GB/day × 4 days is 2.88 × 1.5 × 4.00 = **RM 17.28**, matching the brief.
- **Configurable:** `POST /admin/pricing/rules {channel|null, markup, usdToMyr}` adds a rule (global, or per channel) and reprices every non-overridden variation it affects.
- **Admin override:** `PUT /admin/variations/:id/price {priceMyr}` sets the price for one variation on one channel; `null` returns it to the rule. Website, Shopee and Lazada prices are independent rows.
- **Limit-aware:** every price change is checked against the listing's channel policy *before* it is written. A Shopee override that would push the listing past 7× is refused with `422`, and the response includes `allowedPriceRangeMyr`: the lowest and highest price that would still keep the listing within 7×. Lazada and website have no such limit.
- **Push to marketplaces:** a change writes `PriceChange` (history) and `AuditLog` (who), and in the same transaction enqueues one `PUSH_LISTING_PRICES` job per listing. The job sends every unconfirmed price of that listing in **one** call (Shopee `v2.product.update_price` takes up to 50 models; Lazada `/product/price_quantity/update` takes an XML SKU list). It then marks `pushedPriceMyr` only for the price actually sent: a newer change made meanwhile stays `PENDING` and is pushed next.
- **Provider cost changes** (catalogue sync) reprice every channel automatically, overrides excepted.
- **Never below cost by accident:** every override and every new rule is checked against break-even: `cost × FX ÷ (1 − channel fee % − MIN_MARGIN_PCT)`. With the 14% Shopee commission, a markup of 1.1 loses money on every sale. The rule is refused with `422`, the response says how many SKUs on which channel and gives examples, and nothing is written. A deliberate loss leader goes through with `"acknowledgeLoss": true`, which is recorded in the audit log. Overrides do not follow cost, so a provider price rise can turn one into a loss: the catalogue sync raises an `OVERRIDE_BELOW_COST` alert, and `GET /admin/pricing/below-break-even` lists every active SKU currently priced below break-even.

## 6. Orders

### Intake: push *and* poll

| Channel | How orders arrive |
|---|---|
| Website | `POST /website/orders` from our own website backend, after payment. The website's order `reference` is the idempotency key. Prices are taken from *our* listing (server-side), and a paid amount above the total is rejected. |
| Shopee | Push `code 3` (order status) on `/webhooks/shopee`, verified with `HMAC-SHA256(partner_key, url + "|" + body)`. **Plus** a poll every 5 minutes over `v2.order.get_order_list` (by `update_time`, in windows of 15 days or less), with a 10-minute overlap. |
| Lazada | Push `message_type 0` (trade order) on `/webhooks/lazada`, verified with `HMAC-SHA256(app_secret, app_key + body)`. **Plus** the same poll over `/orders/get`. |

Why both: the push gives the buyer their eSIM in seconds; the poll catches pushes that were lost, rejected during a deploy, or never sent. A push is treated as a **hint**: we always re-read the order from the API (`get_order_detail`, `/order/get` + `/order/items/get`) before acting, so a forged or stale payload cannot create an order. Everything lands in one idempotent `OrderIngestionService.ingest()`, so receiving an order twice (push + poll, two pushes) is harmless. The poller is a single instance across servers (Postgres advisory lock).

We fulfil on payment: Shopee `READY_TO_SHIP` (and later states), Lazada `pending`. `UNPAID` is ignored. Shopee `IN_CANCEL` is not ingested until it resolves.

**Lazada quantity:** Lazada creates *one order item per unit*. They are grouped back into one line per SKU, and each Lazada `order_item_id` is stored on its own `EsimUnit`, so a Lazada partial refund names exactly which eSIM it covers.

### One provider order per unit, never two

```
Order ──ingest (1 tx)──► EsimUnit × quantity ──► PURCHASE_ESIM job per unit
PURCHASE_ESIM: lock unit → open PurchaseAttempt{idempotencyKey} → COMMIT → POST order/create
                         ↳ timeout / 2000 / 0429  → retry later with the SAME key
                         ↳ 5000 "still processing" → wait for the webhook
                         ↳ 4010 / 5044 / 4000     → attempt FAILED, NEW attempt (new key) after backoff
                           (4010 "balance too low" also pauses ALL purchasing until a top-up: §10)
                         ↳ 4001 / 4009 / 4013     → unit FAILED, order flagged needsAttention
Webhook eventType=1 ──verify sign → InboundEvent (dedupe) + job → ACK {"code":"0000","msg":"success"}
  success → attempt SUCCEEDED, unit ISSUED (ICCID, QR, LPA stored on the unit), cost booked, DELIVER_ESIM job
  failure → same rules as a create failure above
15 min later, still no webhook → RECONCILE_PURCHASE asks order/orders by channelOrderNo
```

The defences, from the outside in:

1. **Order level:** `(channel, externalOrderId)` is unique. Two concurrent first deliveries race on the index, and the loser reads the winner's order.
2. **Job level:** one `PURCHASE_ESIM` per unit (dedupe key). The job re-reads the unit under `SELECT … FOR UPDATE` and does nothing unless the unit is `PENDING`/`PURCHASING`.
3. **Provider level:** the attempt and its UUID v4 `idempotencyKey` are **committed before** the HTTP call. A timeout, a crash or a retry re-sends the *same* key, which the provider uses to return the same order instead of selling a second eSIM. Only a definitive provider failure opens a new attempt with a new key.
4. **Database level:** a partial unique index allows only one live attempt per unit, so even two racing workers cannot open two purchases (tested with three concurrent calls).
5. **Webhook level:** events are stored once (unique `dedupeKey`). Applying an issued eSIM is a no-op if the unit already has that ICCID. A *different* second ICCID for the same unit (which a well-behaved provider never sends) is not attached: its cost is booked and the order flagged so someone asks the provider for a refund.

There is no network I/O inside a database transaction, so no locks are held across the wire.

`channelOrderNo` sent to the provider is `<orderNumber>-<n>`, e.g. `SHP-2612150001ABC-2`, so the provider's records trace back to the marketplace order (the same shape as the provider docs' example `SHP-240601ABC-1`).

### Provider webhook signature

Implemented exactly as §7.5 ([`provider-signature.ts`](src/provider/provider-signature.ts)), including the spec's worked example as a unit test. **Arrays (unspecified by the provider):** an array is treated as an object keyed by position, so `data.data[0].iccid` signs as `data.data.0.iccid`. Reasons:
- it is the natural continuation of rule 2 (dot paths all the way down);
- every element is signed, so tampering inside an array is detected;
- it is order-sensitive, like the data itself;
- it needs no serialisation choices (spacing, key order) that two implementations could disagree on.

`PROVIDER_SIGN_ARRAY_MODE=json` switches to "JSON-stringify the array as the value" if the provider confirms that's what they do: a config change, not a code change. Invalid signatures get `401` and are not stored. Valid events for unknown orders still receive the exact success body (as §7.1 requires) and are stored as `IGNORED` for investigation.

Out-of-order status events (eventType 4/5) are ignored when their timestamp is older than what we have.

### Delivery

`DELIVER_ESIM` sends an `ISSUED` unit to the buyer:
- website orders: by email (stubbed: logged, and recorded in `EsimDelivery`);
- Shopee/Lazada: through the marketplace's chat (stubbed in the adapters).

When every unit is delivered, the marketplace order is marked fulfilled (Shopee `ship_order` with a non-integrated tracking number, Lazada `sof/delivered`), and settlement polling starts.

The QR/LPA string is a bearer secret. Buyers see it only once `DELIVERED`, and **nobody sees it for a refunded unit**. Delivery re-checks the unit under lock immediately before and after sending. Delivery is at-least-once: a crash between "sent" and "marked delivered" re-sends the *same* QR, never a new eSIM.

## 7. Refunds

The provider has no refund API, so the model keeps two money flows strictly apart on every `RefundLine` (one line per refunded eSIM):

| | Who decides | Stored as | Ledger |
|---|---|---|---|
| **Buyer refund** | Shopee/Lazada (already paid by them), or our admin (website) | `buyerRefundMyr` | `BUYER_REFUND` |
| **Provider credit** | Provider support, after a manual request; an admin records it (can be 0) | `providerCreditUsd`, `providerTicketRef`, recorded by/at | `PROVIDER_CREDIT` |

On each line, `usageAtRefund` records the eSIM's state when refunded, taken from provider webhooks 4/5: `NOT_PURCHASED`, `NOT_INSTALLED`, `INSTALLED_NOT_ACTIVATED`, `IN_USE`, `USED_UP_OR_EXPIRED`. It drives the suggested buyer amount and tells the admin what to expect from the provider. `GET /admin/refunds/provider-credits/pending` is the admin's work list.

| Channel | Flow |
|---|---|
| Website | `POST /website/orders/:ref/refunds {requestId, unitIds?}`. The refund is `REQUESTED` with suggested amounts, and undelivered units are held. Then `POST /admin/refunds/:id/decision {approve, lines?[{lineId, buyerRefundMyr}]}` approves (optionally adjusting amounts per eSIM) or rejects, which releases the held delivery. |
| Shopee | Returns via `v2.returns.get_return_list` (polled; `ACCEPTED`/`REFUND_PAID`); cancellations via order status `CANCELLED` (full refund). |
| Lazada | Reverse orders via push `message_type 10` + `/reverse/getreverseordersforseller`; cancellations via status `canceled`. |

Marketplace refunds arrive already decided, so they are recorded as `COMPLETED` immediately and are idempotent on `(channel, externalRefundId)`.

**The three cases from the brief** (each is an integration test, and a step in `npm run demo`):

1. **Before activation.** Usage `NOT_INSTALLED` (or `NOT_PURCHASED` if the purchase hadn't happened yet). Suggested buyer refund: 100%. The unit becomes `REFUNDED`, its QR is never shown again, and the provider credit is `PENDING`, so the admin claims the full cost. If the eSIM was never bought, the credit is `NOT_REQUIRED` and the purchase job skips the unit. If the refund lands *while the purchase is in flight*, the late eSIM is stored (we need its ICCID to claim it back), never delivered, and the credit flips to `PENDING`.
2. **After a few days of use.** Usage `IN_USE`. On the website, the suggestion is pro-rata unused whole days for a day pass, and 0 for a data plan (the admin decides). On Shopee/Lazada, the platform's amount is taken as-is. The admin later records the partial provider credit (e.g. 25% of cost). Recording a different amount twice is refused (409); recording the same amount again is idempotent; a credit above the eSIM's cost is refused.
3. **Partial refund (1 of 3).** Only that unit gets a line and is revoked; the other two stay `DELIVERED` and visible. Lazada names the exact unit (`order_item_id`). Shopee only says "1 of item X", so we revoke the unit that hurts least and recovers most: not bought > bought but undelivered > never installed > installed > in use.

## 8. Profit per order

`GET /admin/orders/:id/profit` returns a summary and every ledger line with its source.

**Profit = what the channel actually pays us for the order − what the eSIMs cost us + what the provider credited back**, i.e. `SUM(LedgerEntry.amountMyr)` for the order.

| Line | Source of the number |
|---|---|
| Revenue, fees and buyer refunds (Shopee) | `v2.payment.get_escrow_detail`, `order_income`, once the order is `COMPLETED`: `original_price`, `seller_discount + voucher_from_seller`, `commission_fee`, `service_fee`, `seller_transaction_fee`, `seller_return_refund`. A reconciling line makes the total equal `escrow_amount` exactly. |
| Revenue, fees and buyer refunds (Lazada) | `/finance/transaction/details/get` for the order, classified by `fee_name` (Item Price Credit, Commission, Payment Fee, Reversal…). |
| Revenue and fees (website) | Amount captured by our payment gateway minus the gateway fee (`WEBSITE_GATEWAY_FEE_PCT`); buyer refunds as approved by our admin. |
| Provider cost | `netPriceUsd` of the product, snapshotted on the order item, booked when the provider issues the eSIM (failed purchases cost nothing). |
| Provider credit | Recorded by the admin after the provider's manual refund. |

**Before the marketplace settles**, revenue and fees are `ESTIMATE` rows (configurable fee %), and the order shows `settlementStatus: PROVISIONAL`. When the settlement arrives, the estimates are **replaced atomically** by the real lines, and the order becomes `SETTLED`. Re-syncing is idempotent.

**Currency:** everything is reported in MYR. Provider amounts stay in USD in the ledger (`amount`, `currency`) and are converted with `fxRateToMyr` = the USD→MYR rate **snapshotted on the order** when it arrived (from the pricing rule, 4.00 by default). The cost and the credit of one order therefore use the same rate, and old orders never change when the rate is updated.

Order-level amounts (fees, discounts) are spread over the order's items by item value, using a largest-remainder split so the sen add up exactly. That makes profit by destination and product exact, not approximate.

## 9. Reports

`GET /admin/reports/profit?from&to&groupBy=day,channel,destination` (any subset of the three).

**Why this report:** it answers the question the business depends on: *after marketplace fees, refunds and whatever the provider gave back, which channel and which destination actually make money, and is that changing?* Revenue alone hides Shopee's fees and refund leakage. Profit per destination shows where to re-price. Profit is attributed to the day the order was **placed**, in Malaysia time. `provisionalOrders` shows how many rows still use fee estimates.

`GET /admin/reports/refunds?from&to` is a second, smaller report: refund rate per destination, what buyers got back, what the provider credited, the **leakage** between the two, and how many credits are still to be claimed.

Both reports are also charts in the console (§10).

## 10. Beyond the brief

The brief asks for a working system. These additions are what I would want before running it with real money. Each one answers a specific way the business could lose money or trust.

### 10.1 Back-office console: `/console`

One static page ([`public/console.html`](public/console.html)) with no build step and no dependencies. It calls the same admin API as everything else with the admin API key, so it holds no privileges of its own. It is a local tool: the server hands it the key only in development, and never asks anyone to type one. A production console would sign in per user instead (see [next steps](#14-what-i-would-do-next)). It is served with a strict Content-Security-Policy.

It is laid out like a back-office app: a sidebar, a top bar with the connection state, refresh and theme switch, and a content area that scrolls on its own. Pages show loading placeholders and empty states, audited actions use dialogs, and results appear as notifications.

- **Overview:** 30-day revenue, profit and margin; purchasing state and provider balance; a "needs attention" list that links to the page that fixes each item; profit by channel; and a catalogue summary per channel.
- **Listing grouping visualiser** (the most heavily weighted requirement, made visible). For each destination × type it draws the allowance × days grid:
  - every cell is a product, coloured and labelled by its listing (L1, L2 …);
  - each listing is outlined as the rectangle the solver chose;
  - dropped products are hatched, and the reason is in the tooltip;
  - a meter per listing shows its price ratio against Shopee's 7× limit;
  - "Colour by price" switches to a single-hue log scale, which shows *why* the rectangles fall where they do: price rises along both axes;
  - hovering a cell shows its SKU, price, provider cost, break-even and estimated profit per sale;
  - a table view has the same data;
  - **editing**: click a SKU to set or clear its price (estimated profit and break-even update as you type; a price below break-even needs an explicit, audited confirmation) or to take it off sale; rename a listing with the pencil; **Regroup…** previews what the engine would change, then applies and publishes it. Cells mark admin prices, failed marketplace pushes and SKUs off sale.
  - **building a listing by hand**: **New listing** turns the grid into a selection surface. Drag a rectangle across cells (or click / Space to toggle one); cells in another pinned listing are locked. Live meters show SKUs against the channel limit, the price ratio against 7×, the tiers and the price range, turning amber near a limit and red over it. The server's dry run answers within a fraction of a second with either "Ready" or the exact rule broken ("The highest price is 7.31× the lowest; the limit is 7×. Drop the cheapest or the dearest SKUs."), and the grid recolours to show how the engine would regroup the rest of the bucket. A confirm dialog shows the impact and can publish straight away; the new listing flashes into place. Pinned listings carry a pin, with **Edit SKUs**, **Unpin** and **Delete** actions; engine listings get **Pin**. Escape cancels.

  Switch channel to see the same catalogue as 34 Shopee, 10 Lazada and 10 website listings (35 Shopee once the demo data is loaded: it adds one hand-built listing). The grid is served by `GET /admin/listings/grid`.
- **Profit:** period and group-by controls, KPI tiles, a revenue → fees → refunds → cost → credits → profit waterfall, profit by channel, destination or day, and the table.
- **Refunds:** refund rate, buyer refunds against provider credits, leakage, and the list of provider credits still to claim.
- **Safeguards:** circuit-breaker state and balance; reconciliation issues with "resolve" (audited); SKUs below break-even with "fix price"; dead jobs with "retry"; and the alert history. The sidebar shows a count of open safeguard items. The demo data leaves a normal trading day's problems here on purpose, so the page has real things to show and fix:
  - two reconciliation discrepancies (a provider order whose response was lost, and a second eSIM issued for a delivered unit);
  - a campaign price on Shopee that a 35% provider cost rise turned into a loss;
  - a Shopee price push refused because the model is in a Flash Sale (a dead job: retry it, the sale has ended in the server's fake Shopee);
  - the alerts those raised, plus a low balance and a 4010 pause that resumed after a top-up.

  It also leaves catalogue edits to look at in **Listing grouping**: a renamed Vietnam listing, a Thailand SKU off sale, and a hand-built, pinned Shopee listing, "Hong Kong & Macau Long-Stay eSIM 1-3GB/Day, 11-14 Days". Those 9 long-stay day passes are products the engine drops as long-tail, listed on purpose by a person.

Colours come from a palette that was checked with a validator for colour-blind separation. Identity is never conveyed by colour alone: cells carry listing labels, and there are outlines and table views. Light and dark themes are both supported.

### 10.2 Money-leak safeguards

| Risk | Safeguard |
|---|---|
| **The provider's prepaid balance runs out.** Without protection, every queued purchase fails with 4010, backs off, retries, exhausts its attempts and ends `FAILED`, and someone re-queues hundreds of orders by hand. | **Circuit breaker** ([`provider-account.service.ts`](src/safeguards/provider-account.service.ts)):<br>• the first 4010 pauses all purchasing and alerts ops once;<br>• queued purchases *wait* without using up their attempts (a `DeferJob` outcome of the queue);<br>• the balance (`/account/balance`) is probed every minute, and purchasing resumes by itself after the top-up, waking every waiting purchase at once;<br>• a low-balance warning fires *before* it runs out;<br>• an admin can resume manually, with a reason that is audited. |
| **We pay for an eSIM we don't know about**: a bug, a manual purchase on the provider portal, a create that succeeded after we gave up. | **Daily provider reconciliation** ([`reconciliation.service.ts`](src/safeguards/reconciliation.service.ts)): an independent three-way check between the provider's order list (`/order/list`), our eSIM units and our ledger. It finds:<br>• orphan provider orders;<br>• duplicate eSIMs for one unit;<br>• eSIMs issued for units we marked failed or refunded;<br>• eSIMs we hold that the provider doesn't list;<br>• issued eSIMs with no cost booked (profit overstated);<br>• provider credits pending too long.<br>Each finding records the money at stake and what to do. Detection is idempotent, and resolving is audited. |
| **An admin types a price below cost**, or a markup that can't cover marketplace commission. | **Break-even guardrail** (§5): refused unless `acknowledgeLoss`; overrides turned into losses by cost changes are alerted and listed. |

### 10.3 Proof, not promises

- **Exactly-once under load** ([`test/stress/concurrency.spec.ts`](test/stress/concurrency.spec.ts)). Four full application instances (separate connection pools and workers, like pods) share one database and one simulated provider. Meanwhile:
  - every order is posted twice, concurrently, to different instances;
  - the provider times out *after accepting* 10% of purchases;
  - a quarter of its webhooks are replayed.

  Result of `npm run test:stress` on a laptop:

  | Orders | Order POSTs | eSIM units | Provider create calls | eSIMs the provider sold | Webhooks replayed | Delivered | Costs booked | Dead jobs | Time |
  |---|---|---|---|---|---|---|---|---|---|
  | 1,000 | 2,000 | 1,999 | 2,099 | **1,999** | 702 | **1,999** | **1,999** | 0 | 21 s |

  The 100 extra create calls are timeout retries with the *same* idempotency key; the provider sold exactly one eSIM per unit. A 150-order version runs in every `npm test`.
- **Property-based tests** ([`test/unit/properties.spec.ts`](test/unit/properties.spec.ts)):
  - on hundreds of random (and sparse) grids, the grouping solver always returns a partition into rectangles within every SKU and price-ratio limit, independent of input order;
  - for *random cost shocks* (each product ×0.2–×5, up to 30% discontinued), every channel's plan still validates;
  - `allocate()` never loses or invents a sen;
  - the break-even price is the lowest price that does not lose money;
  - for any webhook body, signing then verifying succeeds, and changing any single value breaks the signature.
- **It already caught a real bug.** Writing the circuit-breaker test exposed one in the original purchase flow. When `order/create` *itself* refused with a retryable code (5044, 4010), the retry was enqueued from inside the running purchase job with that job's own dedupe key, so the queue silently coalesced it away and the unit stayed `PENDING` forever. The webhook path was unaffected, which is why the earlier tests passed. The purchase job now reschedules itself, and a regression test covers the create-time path.

### 10.4 Operations

- **API reference at `/docs`.** The OpenAPI 3.1 document is *generated from the code*: routes, methods and path parameters come from Nest's route metadata, and request schemas from the very Zod schemas the server validates with. A test asserts that every registered route is documented, so the docs cannot drift.
- **Prometheus metrics at `/metrics`**:
  - queue depth by type and status, and queue lag (oldest due job);
  - job outcomes and durations;
  - provider create outcomes;
  - order-to-eSIM latency;
  - webhook signature failures by source;
  - provider balance, circuit-breaker state, open discrepancies, credits pending.

  State metrics are read from Postgres at scrape time, so every instance reports the same truth.
- **Ops alerts** ([`ops-alerts.ts`](src/safeguards/ops-alerts.ts)): structured `alert=<code>` log lines, ready for a log-based alert rule, and stored in `OpsAlert`, so the console shows alerts from every process (API, workers, scripts). A job that gives up raises `JOB_DEAD`.
- **Dead jobs** can be retried (`POST /admin/jobs/:id/retry`, audited). A marketplace rejecting a value (Shopee's per-model `failure_list`) is a permanent error: the job is parked at once instead of retrying ten times.
- **CI** ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)): type-check, lint, all tests against a Postgres service on Node 22 and 24, the 1,000-order stress test and the build. A second job builds the app, loads the demo into a fresh database and runs the browser tests in Chromium.

## 11. API

All admin routes need `x-api-key: $ADMIN_API_KEY`; `x-actor: <name>` is written to the audit log. Website routes need `x-api-key: $WEBSITE_API_KEY`. Errors are `{ code, message, details? }`.

| Method & path | Purpose |
|---|---|
| `GET /health` | Liveness + DB |
| `GET /website/listings?destination=CN` | Shop page data (website channel) |
| `POST /website/orders` | Place a paid order (idempotent on `reference`; 201 new / 200 existing) |
| `GET /website/orders/:reference` | Order + eSIMs (QR only when delivered and not refunded) |
| `POST /website/orders/:reference/refunds` | Buyer refund request |
| `POST /webhooks/provider` · `/webhooks/shopee` · `/webhooks/lazada` | Inbound webhooks (signature-verified) |
| `POST /admin/catalogue/sync` | Pull the provider catalogue (`/products/list`, all pages) |
| `GET /admin/listings/plan?channel=&format=markdown` | Dry-run grouping |
| `GET /admin/listings/preview?channel=` | What applying the plan would change |
| `POST /admin/listings/apply` · `/admin/listings/publish` | Write the plan · create marketplace listings |
| `PATCH /admin/listings/:id` · `PUT /admin/variations/:id/on-sale` | Rename a listing · stop/resume selling a SKU |
| `POST /admin/listings/draft` · `POST /admin/listings` | Dry-run a hand-built listing (rule check + regroup of the rest) · create it (pinned) |
| `PUT /admin/listings/:id/products` · `PUT /admin/listings/:id/pinned` · `DELETE /admin/listings/:id` | Change a pinned listing's SKUs · pin/unpin · delete a hand-built listing |
| `GET /admin/listings?channel=&destination=` | Listings with prices and sync status |
| `GET/POST /admin/pricing/rules` · `PUT /admin/variations/:id/price` | Pricing rules · per-variation override |
| `GET /admin/orders?channel&status&needsAttention&cursor` · `GET /admin/orders/:id` | Orders (cursor pagination) · full detail incl. attempts and refunds |
| `GET /admin/orders/:id/profit` | Profit with every ledger line |
| `POST /admin/orders/:id/retry-failed` | Re-queue failed units (e.g. after a balance top-up) |
| `POST /admin/refunds/:id/decision` | Approve/reject a website refund |
| `GET /admin/refunds/provider-credits/pending` · `POST /admin/refund-lines/:id/provider-credit` | Provider-credit work list · record a credit |
| `GET /admin/reports/profit` · `GET /admin/reports/refunds` | Reports |
| `POST /admin/marketplaces/:channel/poll` · `GET /admin/jobs/problems` · `POST /admin/jobs/:id/retry` | Poll now · dead/failing jobs · retry a dead job |
| `GET /admin/listings/grid?channel=` | The grouping as a grid: every product in its listing or dropped, with price, cost, break-even |
| `GET /admin/pricing/below-break-even?channel=` | Active SKUs priced below break-even after fees |
| `GET /admin/provider/status` · `POST /admin/provider/check-balance` · `POST /admin/provider/resume` | Circuit breaker and provider balance |
| `GET /admin/reconciliation/issues` · `POST /admin/reconciliation/run` · `POST /admin/reconciliation/issues/:id/resolve` | Provider reconciliation |
| `GET /admin/alerts?take=` | Ops alert history (all processes) |
| `GET /console` · `GET /docs` · `GET /docs/openapi.json` · `GET /metrics` | Console · API reference · OpenAPI document · Prometheus metrics |

The full, always-current list with request schemas is at `/docs`.

```bash
curl -s localhost:3000/website/orders -H 'x-api-key: change-me-website' -H 'content-type: application/json' -d '{
  "reference": "W1001", "buyer": {"name": "Aisyah", "email": "aisyah@example.com"},
  "items": [{"sku": "ES-CN-D-1GB-4D", "quantity": 2}, {"sku": "ES-TH-P-10GB-7D", "quantity": 1}],
  "amountPaidMyr": "69.96"}'
curl -s localhost:3000/website/orders/W1001 -H 'x-api-key: change-me-website'   # eSIMs arrive within a second in mock mode
```

## 12. Tests

```bash
npm test                 # everything (needs the database from docker compose)
npm run test:unit        # no database
npm run test:integration
npm run test:stress      # 1,000 orders on 4 instances (§10.3)
npm run build && npm run test:e2e   # the console in a real browser (Playwright)
npm run typecheck && npm run lint
```

**146 tests in 15 files, plus 11 browser tests.** Integration tests boot the *real* Nest application against a real PostgreSQL database (`esim_test`), with the provider and marketplaces replaced by in-process fakes. The fakes return the platforms' own payload shapes and record what we send them, so the real adapter mapping code is exercised. The job worker is off in tests; each test runs jobs and delivers provider webhooks explicitly, so every step is visible and deterministic.

| Area | What is covered |
|---|---|
| Grouping (unit) | Every channel's plan satisfies its limits; every product listed once or dropped with a reason; no mixing of destinations/types; determinism; the brief's RM 17.28 example; 34 Shopee / 10 Lazada listings; HK trimming only on marketplaces; dominated product dropped; the DP finds the minimum on synthetic grids (incl. sparse ones); SKUs unique and marketplace-safe; pinned listings are kept as built while the engine groups only the rest; a hand-built selection is checked against every channel rule with a readable reason |
| Money & pricing (unit) | Half-up rounding without float error; override precedence; exact allocation (no lost sen, negatives, zero weights) |
| Signatures (unit) | Provider §7.5 worked example, nesting, both array modes, tamper detection; Shopee and Lazada API + push signatures |
| Mapping (unit) | Shopee `tier_variation`/`tier_index`; Lazada unit grouping, `1,234.50` amounts, fee classification; order status derivation; refund usage classification and pro-rata suggestion |
| Orders (integration) | One purchase per unit with QR stored per unit; duplicate website POSTs (concurrent); duplicate provider webhook (no second delivery or cost); timeout-after-accept retried with the **same** key, so 1 eSIM; 5044 retried with a **new** key; permanent 4013 fails only that unit; three racing workers, so one purchase; lost webhook recovered by reconciliation; bad signature 401; unknown-order webhook still ACKed with the exact body; out-of-order status events ignored; validation errors |
| Marketplaces (integration) | Shopee push to escrow settlement end to end (estimates replaced, profit = escrow − cost); duplicate push + overlapping poll, so one order; poll-only recovery; unpaid ignored; forged push 401; unknown SKU parked as DEAD for ops; Lazada quantity 3 as 3 order items mapped to units; Lazada finance settlement (idempotent re-sync) |
| Refunds (integration) | Case 1 website (request idempotent, QR hidden, full credit, profit); refund before purchase (nothing bought or delivered); refund during purchase (late eSIM kept, not delivered, credit pending); rejected refund releases delivery; case 2 Shopee return after use (buyer vs provider amounts, 409 on conflicting credit, credit above cost refused); case 3 Lazada 1 of 3 and Shopee "least-used unit" selection; Shopee cancellation |
| Pricing & reports (integration) | Re-applying the plan is a no-op; override pushed to Shopee in one call; 7× violation refused with the allowed range while Lazada accepts it; clearing an override; channel rule reprices only that channel and queues one push per listing; profit report equals the ledger; refund report; every job type has a handler |
| Safeguards (integration) | 4010 pauses all purchasing after one provider call, waiting purchases keep their attempts, and a top-up resumes and delivers everything; low-balance warning fires once and re-arms; manual resume audited; break-even refusal, acknowledged loss, leak report; a loss-making Shopee markup refused with nothing written; reconciliation finds each of 5 planted discrepancies once with the money at stake, finds nothing on clean data, resolves with audit |
| Console editing (integration) | A Shopee price refused during a Flash Sale becomes one dead job (no pointless retries) with a `JOB_DEAD` alert, and an admin retry pushes it once the sale ends; alerts are read from the database; a cost rise that strands an admin price is listed below break-even and alerted; a renamed listing keeps its title across regrouping and reaches Shopee; a SKU taken off sale gets stock 0 on Shopee and is refused by website checkout until resumed; the preview of an unchanged catalogue is empty |
| Manual listings (integration) | Dry run writes nothing; create pins the listing, regroups the rest, re-applying is a no-op and publishing works, with every product still listed once; a 60-SKU, 79× selection is refused with both rules named and nothing written; a product in another pinned listing is refused; edit SKUs then delete returns them to the engine; an engine listing can be pinned and unpinned but not deleted (409); a live item replaced by a regroup is unlisted on Shopee; a reshaped live item is flagged and the flag clears when its SKUs return |
| System safety (integration) | Found in a whole-system review, each pinned by a test. A price changed while the previous push to Shopee is running still reaches Shopee (the running job runs once more), while a purchase asked for again is never repeated. Retrying a dead job that a newer job covers marks it superseded instead of failing. A discounted website order never refunds more than the buyer paid. Two publishes at once create each marketplace item once (fails without the lock). Two hand-built listings over the same SKUs at once give one listing and one refusal, not a server error. A listing that regrouping brings back after its item was unlisted is published again, not left dead. Requests that change nothing (the same price, the same title, the same pricing rule) write no audit row, price change or marketplace job. A pricing rule that would price eSIMs at RM 0 is refused |
| Console in a browser (Playwright, `e2e/`) | The real server on its own database with the demo data, driven like an admin. In every dialog, **Cancel, Back, Close and Escape save nothing**, checked against the API after each click. Enter saves; Save stays disabled until the price changes; a price below break-even needs the box ticked; stop and resume selling; rename and restore; pin and unpin; build a listing by clicking and by dragging, then delete it; regroup closes without applying; resolve a discrepancy; "Fix price…". Every page, channel and view loads with no script or console error. Shown to fail on the console version that saved on Cancel |
| Operations (integration) | Every registered route appears in the OpenAPI document; request schemas come from the validators; docs served without a CDN and without path traversal; grid places all 570 products exactly once; console served with CSP; metrics in Prometheus format |
| Properties (unit, fast-check) | See §10.3 |
| Concurrency (stress) | See §10.3 |

## 13. Assumptions

- **Marketplace field names** are written from the Shopee Open Platform v2 and Lazada Open Platform docs without live credentials. Each platform's mapping lives in one adapter file ([`shopee.adapter.ts`](src/channels/shopee/shopee.adapter.ts), [`lazada.adapter.ts`](src/channels/lazada/lazada.adapter.ts)), so correcting a field against a real sandbox is a local change. Lazada reverse-order `refund_amount` is assumed to be in ringgit (not sen).
- **Shopee returns** are polled (`get_return_list`) rather than relying on a push code. Cancellations come through order status pushes.
- **Shopee/Lazada listing creation** (`add_item` + `init_tier_variation`, `/product/create`) is implemented for the tier/SKU structure. Category, attributes, images and logistics must be configured per shop and are out of scope. Mock mode publishes to the fakes.
- **Delivery** to buyers is stubbed: email for the website, marketplace chat for Shopee/Lazada. The QR/LPA is stored per unit as required.
- **Marketplace buyer refunds** are taken as decided by the platform; we act only on completed ones (money returned). Pending returns do not yet hold delivery (see next steps).
- **FX:** one configurable USD→MYR rate, snapshotted per order and used for both its cost and any credit. Prices use the same rate.
- **Provider cost** is the catalogue `netPrice` at order time (the webhook carries no price).
- **Website payments** are already captured when our website calls `POST /website/orders`. The gateway fee is a configured percentage, and the gateway refund call is a stub.
- **"Unlimited-class"** is no cap, or ≥ 50 GB/day. It only affects grouping tie-breaks, never what the buyer is shown.
- **Sparse tier grids are allowed** (China's data-plan listing has 1GB without 5 days). Both platforms let a variation combination be absent.
- **Known upstream warning:** Prisma 7's query engine runs some nested reads in parallel inside a transaction, which makes `pg` print a deprecation warning. `pg` serialises them, so behaviour is correct.
- **Provider list times:** `/order/list` time filters are sent as ISO-8601 UTC without milliseconds, the format of the provider's own examples. The reconciliation keeps one hour away from the window edges, so clock skew between our `issuedAt` and the provider's `createdTime` cannot cause false "missing" findings.
- **Mock mode keeps the fake provider and marketplaces in memory, per process.** Two things keep that from leaking into the console. `npm run demo` ends with a payout step: Shopee and Lazada settle every demo order before the process exits, so no settlement poll is left for a server that can't see the fake orders. In local development the fake provider also rebuilds its order history from the eSIMs we recorded when it starts, as a real provider keeps its history, so a reconciliation after a restart doesn't flag every eSIM as missing. In live mode neither is needed.

## 14. What I would do next

- **Hold delivery on pending marketplace returns/cancellations** (Shopee `IN_CANCEL`, open returns), and auto-accept cancellation requests for undelivered orders.
- **Usage-based refund suggestions** for data plans (`/order/usage`), and early **termination** (`/order/terminate`) of refunded eSIMs whose card type supports it, to stop us paying for data we refunded.
- **Real delivery:** a QR image rendered from the LPA string and sent by email (with an idempotency key); Shopee/Lazada chat APIs.
- **A daily FX rate table** (bank rate at the time of each provider top-up), instead of one configured rate.
- **Catalogue sync on a schedule**, with a regrouping diff that pushes structural listing changes to the marketplaces.
- **Alert routing:** send `OpsAlerts` to Slack/PagerDuty, and add Prometheus alert rules on queue lag, dead jobs and `esim_provider_purchasing_paused`.
- **More console write actions:** refund decisions and recording provider credits (prices, listing titles, on-sale state, regrouping, job retries and reconciliation are already there). Plus per-user login instead of a shared API key.
- **Reshaping a live item's tiers on the marketplace:** a replaced item is unlisted automatically and a reshaped one is flagged "update on marketplace"; pushing the new tiers to it (`update_tier_variation` / Lazada `UpdateProduct` SKUs) instead of flagging it is the next step.
- **Response schemas in the OpenAPI document**, and contract tests against the Shopee/Lazada sandboxes.

---

<details><summary>Project layout</summary>

```
src/
  catalogue/      normalise provider products, sync, grouping engine (grouping/), listing service
  pricing/        price rules (pure) + service (overrides, limit checks, push jobs)
  provider/       provider port, HTTP client, mock, webhook signature + intake
  channels/       channel-neutral types, Shopee + Lazada adapters (live transport + fakes), push/poll sync
  orders/         ingestion, fulfilment (purchase/reconcile), delivery, status derivation, read models
  refunds/        refund cases, unit selection, usage classification, provider credits
  ledger/         per-order money ledger, settlement replacement, profit
  reports/        profit and refund reports (SQL)
  jobs/           Postgres job queue (outbox, SKIP LOCKED worker, defer without using an attempt)
  safeguards/     provider circuit breaker + balance monitor, provider reconciliation, ops alerts
  observability/  Prometheus metrics
  api/            HTTP controllers (website, webhooks, admin, console, docs, metrics), OpenAPI generator
public/           console.html (back-office console)
scripts/          print-listings, seed, demo
test/unit, test/integration, test/stress
docker-compose.yml (optional local Postgres), .github/workflows/ci.yml
```
</details>
