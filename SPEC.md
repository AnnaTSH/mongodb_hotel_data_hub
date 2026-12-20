# Hotel Data Hub — Project Specification

A small backend that ingests hotel data from several differently-shaped sources into MongoDB,
builds one trusted reservations model, computes revenue-management metrics, checks data quality,
and serves everything through a REST API and Metabase-ready collections.

**Why this project exists:** to turn messy sources (APIs, SaaS tools, non-relational databases) into a
single source of truth for Revenue Management and other non-technical teams. The stack is MongoDB + Node.js.
All data is simulated. No real guest data is used.

---

## 1. Goals and non-goals

**Goals**
1. Demonstrate strong, hands-on MongoDB: data modelling, aggregation pipelines, indexes, `explain()`.
2. Demonstrate ELT from multiple heterogeneous sources into one canonical model.
3. Demonstrate data-quality thinking: reconciliation, freshness, duplicates, schema drift, late data.
4. Produce business-ready metrics (occupancy, ADR, RevPAR, pickup, channel mix) that a non-technical user can chart in Metabase.
5. Be small enough to finish in about 1–2 weeks of evenings, and clear enough to explain to someone else.

**Non-goals**
- No frontend. Dashboards are built in Metabase (optional) on top of the data.
- Not a PMS, booking engine or pricing engine.
- No authentication system beyond a simple API key.

---

## 2. Architecture

```
 SOURCES (simulated)            RAW LAYER                CANONICAL              SERVING
 ┌───────────────┐         ┌──────────────────┐
 │ PMS API       │────────▶│ raw_pms_*        │──┐
 │ (Mews-like)   │         └──────────────────┘  │     ┌──────────────┐     ┌───────────────┐
 ├───────────────┤         ┌──────────────────┐  ├────▶│ reservations │────▶│ daily_metrics │──▶ REST API
 │ Channel / OTA │────────▶│ raw_channel_*    │──┤     └──────────────┘     │ pickup_snaps  │──▶ Metabase
 │ feed          │         └──────────────────┘  │            │             └───────────────┘
 ├───────────────┤         ┌──────────────────┐  │            ▼
 │ Rates & comp  │────────▶│ raw_rates        │──┘     ┌──────────────┐
 │ set (SaaS)    │         └──────────────────┘        │ dq_runs      │──▶ REST API (/dq)
 └───────────────┘                                     └──────────────┘
```

Pipeline stages (each is a separate, re-runnable CLI command):

1. `generate`: create deterministic simulated source files/payloads, including injected defects.
2. `ingest`: load each source into its raw collection, idempotently.
3. `normalise`: build or update canonical `reservations` from the raw collections.
4. `metrics`: build `daily_metrics` and `pickup_snapshots`.
5. `dq`: run data-quality checks and store results.
6. `serve`: start the REST API.

---

## 3. Tech stack and constraints

| Area | Choice |
|---|---|
| Runtime | Node.js current LTS, TypeScript (strict), ES modules |
| Database | MongoDB 7 or 8 (Docker image `mongo:8`) |
| DB access | Official `mongodb` driver. **Do not use Mongoose**; pipelines and indexes must be explicit. |
| API | Express 5 |
| Validation | Zod |
| Tests | Vitest, running against a real MongoDB from Docker Compose |
| Lint/format | ESLint + Prettier |
| Dev env | Docker Compose (`mongo`, optional `metabase`) |
| Config | `.env` + a typed config module |

Constraints:
- All dates stored as BSON `Date` in UTC. Stay dates are midnight UTC.
- Money stored as integer minor units (cents) plus a currency code. Never floats.
- Every pipeline stage must be idempotent: re-running it must not create duplicates or change results.
- No secrets in the repo.

---

## 4. Simulated sources

Field names are illustrative and "Mews-like", not a copy of any vendor API. If you later want to use a real
vendor demo environment, adapt the adapter layer only.

Simulation scale: 3 properties, 4 room categories each, 12 months of history plus 3 months of future stays,
roughly 30–60k reservations. Generation must be **seeded and deterministic**.

### 4.1 PMS reservations (nested JSON)
```json
{
  "id": "res_000123",
  "number": "1042-77",
  "propertyId": "prop_bcn_01",
  "state": "Confirmed",
  "createdUtc": "2026-03-02T10:15:00Z",
  "updatedUtc": "2026-03-02T10:15:00Z",
  "startUtc": "2026-05-10T00:00:00Z",
  "endUtc": "2026-05-13T00:00:00Z",
  "roomCategoryId": "cat_deluxe",
  "channel": "Booking.com",
  "adults": 2,
  "children": 0,
  "guestId": "g_8812",
  "items": [
    { "type": "NightRevenue", "date": "2026-05-10", "net": 14500, "tax": 1450, "currency": "EUR" },
    { "type": "NightRevenue", "date": "2026-05-11", "net": 14500, "tax": 1450, "currency": "EUR" },
    { "type": "Extra", "date": "2026-05-11", "net": 2000, "tax": 420, "currency": "EUR" }
  ]
}
```
States: `Confirmed`, `Started`, `Processed`, `Canceled`.

### 4.2 Channel / OTA bookings (flat, different vocabulary)
```json
{
  "bookingRef": "BK-99812345",
  "pmsConfirmationNumber": "1042-77",
  "source": "booking_com",
  "status": "booked",
  "bookedAt": "2026-03-02T11:15:00+01:00",
  "checkIn": "2026-05-10",
  "checkOut": "2026-05-13",
  "roomType": "Deluxe Double",
  "totalPrice": { "amount": 435.00, "currency": "EUR" },
  "commissionPct": 15
}
```
Statuses: `booked`, `cancelled`, `no_show`. Prices are decimals including tax. Timestamps are local with offsets.
`pmsConfirmationNumber` is sometimes missing.

### 4.3 Rates and comp set (SaaS-style daily CSV or JSON)
```json
{ "date": "2026-05-10", "propertyId": "prop_bcn_01", "roomCategory": "Deluxe",
  "publishedRate": 165.0, "compSetAvgRate": 172.4, "roomsAvailable": 12 }
```
`roomsAvailable` is physical inventory per room category per night, used as the denominator for occupancy and RevPAR.

### 4.4 Injected defects (the generator must support turning these on)
- Duplicate deliveries of the same reservation, and out-of-order updates.
- Late-arriving updates (a cancellation arriving days after the stay date).
- PMS vs channel price mismatches (some above and some below tolerance).
- Channel bookings with no matching PMS reservation, and PMS reservations that should exist in the channel feed but do not.
- Missing fields and wrong types.
- Schema drift partway through the history: a new field appears (e.g. `loyaltyTier`) and a field is renamed.
- A day where one source delivers nothing (freshness gap).
- Timezone offsets that shift a booking across a date boundary.

---

## 5. MongoDB data model

### 5.1 Collections

| Collection | Purpose | Notes |
|---|---|---|
| `properties` | Reference data | Small, stable. Referenced by id. |
| `room_categories` | Reference data + inventory per property | Includes mapping from channel `roomType` names to canonical categories. |
| `raw_pms_reservations` | Payloads exactly as received | Plus `_ingest` metadata: `source`, `batchId`, `ingestedAt`, `payloadHash`. |
| `raw_channel_bookings` | Same pattern | |
| `raw_rates` | Same pattern | |
| `ingestion_batches` | One doc per run | Counts: received, inserted, duplicates, rejected. |
| `reservations` | **Canonical model** | One document per real-world reservation, built from PMS + channel. |
| `daily_metrics` | Materialised metrics | One doc per `propertyId` + `stayDate` + `channel`. Written with `$merge`. |
| `pickup_snapshots` | Daily "on the books" snapshots | Enables pickup/pace analysis. |
| `dq_runs` | Data-quality results | One doc per check per run. |

### 5.2 Canonical `reservations` document (target shape)
```json
{
  "_id": "res_000123",
  "propertyId": "prop_bcn_01",
  "keys": { "pms": "res_000123", "pmsNumber": "1042-77", "channelRef": "BK-99812345" },
  "status": "confirmed",
  "channel": "booking_com",
  "bookedAt": "2026-03-02T09:15:00Z",
  "checkIn": "2026-05-10T00:00:00Z",
  "checkOut": "2026-05-13T00:00:00Z",
  "nights": 3,
  "leadTimeDays": 69,
  "roomCategory": "deluxe",
  "guests": { "adults": 2, "children": 0, "guestId": "g_8812" },
  "revenue": { "currency": "EUR", "roomNet": 43500, "extrasNet": 2000, "tax": 4320 },
  "nightly": [
    { "date": "2026-05-10T00:00:00Z", "net": 14500 },
    { "date": "2026-05-11T00:00:00Z", "net": 14500 },
    { "date": "2026-05-12T00:00:00Z", "net": 14500 }
  ],
  "lineage": { "pmsBatchId": "b_...", "channelBatchId": "b_...", "schemaVersion": 2 },
  "dq": { "channelPriceDiffPct": 0.4, "flags": [] },
  "updatedAt": "2026-03-02T10:20:00Z"
}
```

**Modelling decisions to implement and document in `docs/decisions.md`:**
- `nightly` is **embedded**: bounded size (a stay is rarely more than 30 nights) and always read together with the reservation.
- Guests are **referenced by id** only. No PII is stored.
- Raw payloads are kept separate from canonical data, so any canonical document can be rebuilt from raw.
- Metrics are **pre-aggregated** into `daily_metrics` rather than computed on every API call. State the trade-off.
- Money stored as integer minor units.

### 5.3 Indexes (must be created in code, with a short rationale comment each)
- `raw_*`: unique on (`_ingest.source`, `sourceId`, `_ingest.payloadHash`) for idempotent ingestion.
- `raw_*`: TTL index on `_ingest.ingestedAt` (e.g. 90 days), configurable.
- `reservations`: compound (`propertyId`, `checkIn`, `status`). Choose and justify field order using equality → sort → range.
- `reservations`: unique sparse on `keys.channelRef`.
- `reservations`: partial index on `status: "confirmed"` for the metrics query.
- `daily_metrics`: unique on (`propertyId`, `stayDate`, `channel`).
- `pickup_snapshots`: compound (`propertyId`, `stayDate`, `snapshotDate`).
- `dq_runs`: (`check`, `ranAt` descending).

For each hot query, store its `explain("executionStats")` summary in `docs/explain/` and note
`totalKeysExamined` vs `totalDocsExamined` vs `nReturned`.

---

## 6. Pipelines (ELT) in detail

### 6.1 Ingest
- Read source files/payloads produced by the generator, in batches.
- `bulkWrite` with upserts keyed on source id + payload hash. Re-running the same batch inserts nothing.
- Record a document in `ingestion_batches` with counts.
- Reject (but store in a `rejected` array or collection with reason) records that fail a minimal schema check. Never crash the whole batch for one bad record.

### 6.2 Normalise
- Pick the latest valid version of each PMS reservation (by `updatedUtc`, handling out-of-order delivery).
- Join to channel bookings by `pmsConfirmationNumber`; fall back to (property, check-in, check-out, room category, price within tolerance) when it is missing. Document the matching rules.
- Map vocabularies (`Canceled` / `cancelled` → `cancelled`; channel `roomType` → canonical category; `booking_com` / `Booking.com` → `booking_com`).
- Convert prices (decimals incl. tax) to minor units net of tax where needed.
- Write via an aggregation ending in `$merge` into `reservations`, or via bulk upserts. Either is acceptable, but must be idempotent.
- Compute `nights`, `leadTimeDays`, `nightly[]`.

### 6.3 Metrics (the core use of the aggregation framework)
Definitions (state them in `docs/metrics.md` and keep one definition per KPI):
- **Rooms sold** = confirmed/started/processed reservation-nights; cancelled excluded.
- **Occupancy** = rooms sold / rooms available.
- **ADR** = room net revenue / rooms sold.
- **RevPAR** = room net revenue / rooms available.
- **Pickup (N days)** = rooms on the books for a stay date today minus rooms on the books N days ago.
- **Cancellation rate** = cancelled / (created) by booking date.
- **Channel mix** = share of rooms sold and revenue by channel.

The pipeline set must use, at least once each and meaningfully:
`$match`, `$unwind` (on `nightly`), `$group`, `$lookup` (inventory), `$addFields`/`$project`, `$dateTrunc`/`$dateDiff`,
`$bucket` (lead-time or length-of-stay distribution), `$facet` (one query returning several breakdowns),
`$setWindowFields` (7-day moving average of ADR; running totals), `$cond`/`$switch`, and `$merge` (materialising results).

Late data rule: for stay dates where data is still maturing, store `null` rather than `0` for metrics that cannot be known yet.

### 6.4 Pickup snapshots
- Each run takes a snapshot: for every future stay date in a configurable horizon (e.g. 90 days),
  store rooms on the books and revenue on the books, keyed by `snapshotDate`.
- The generator must be able to "replay" history day by day so that snapshots exist for past days.

### 6.5 Data quality (store each result in `dq_runs`)
| Check | Rule |
|---|---|
| Freshness | Each source delivered a batch in the last 24 h. Flag the gap day from the generator. |
| Completeness | Every non-direct PMS reservation has a channel booking, and vice versa. |
| Reconciliation | PMS total vs channel total within a tolerance (default 0.5%); report count and amount of outliers. |
| Duplicates | No duplicate canonical keys; report raw duplicate rate. |
| Schema drift | Detect unknown, missing or renamed fields in raw payloads versus the expected schema. |
| Referential integrity | Every reservation points to a known property and room category. |
| Volume anomaly | Daily booking counts outside a rolling band are flagged. |
| Metric sanity | Occupancy between 0 and 1.0 (flag over-100%), ADR within plausible range. |

Each check records: `check`, `status` (`pass`/`warn`/`fail`), `observed`, `threshold`, `sampleIds`, `ranAt`.

---

## 7. REST API

All endpoints return JSON, validate inputs with Zod, and support `propertyId`, `from`, `to`.
Protect with an `x-api-key` header from `.env`.

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Liveness and DB connectivity. |
| GET | `/properties` | List properties. |
| GET | `/reservations/:id` | One canonical reservation, including lineage and DQ flags. |
| GET | `/reservations` | Filter by property, status, channel, check-in range. Cursor pagination, not `skip`. |
| GET | `/metrics/daily` | Occupancy, ADR, RevPAR per day; optional `groupBy=channel`. |
| GET | `/metrics/pickup` | Pickup for a stay-date range over N days. |
| GET | `/metrics/channel-mix` | Share of rooms and revenue by channel. |
| GET | `/dq/status` | Latest result per check with an overall status. |
| GET | `/dq/history` | History of a given check. |

Errors use a consistent shape: `{ "error": { "code": "...", "message": "..." } }`.

---

## 8. Metabase (optional but recommended)

- Add a `metabase` service to Docker Compose and connect it to the MongoDB database.
  Check current Metabase docs for MongoDB connection settings.
- Point Metabase at the **materialised collections** (`daily_metrics`, `pickup_snapshots`, `dq_runs`), not at raw data.
- Document 3 example questions/dashboards with screenshots in `docs/metabase.md`:
  1. Occupancy, ADR and RevPAR by month and property.
  2. Pickup curve for the next 30 days.
  3. Data-quality status board.
- Goal: show that a business user can self-serve because the data underneath is right.

---

## 9. Non-functional requirements

- **Idempotency:** every CLI command safe to run twice.
- **Observability:** structured logs (pino) with batch ids and counts. Each command prints a short summary.
- **Performance target:** rebuilding `daily_metrics` for 12 months on the default dataset in under 30 s on a laptop. Document the measured number.
- **Testing:** unit tests for normalisation and mapping, and integration tests for ingestion idempotency, canonical build, metric correctness against a small hand-computed fixture, and each DQ check (one passing and one failing case).
- **Docs:** `README.md` with a 5-minute quick start (`docker compose up`, `npm run ...`), `docs/decisions.md`, `docs/metrics.md`, `docs/explain/`.
- **Reproducibility:** `npm run demo` runs generate → ingest → normalise → metrics → dq on a fresh database.

---

## 10. Milestones and acceptance criteria

Work through these in order, one milestone per Claude Code session. Do not start the next milestone until the current one passes.

**M0: Scaffold.** Repo, TypeScript strict, ESLint/Prettier, Vitest, Docker Compose with MongoDB, typed config, `npm run test` passes with one smoke test that connects to MongoDB.

**M1: Generator.** Deterministic data for the three sources with a `--seed` flag and switchable defects (section 4.4). Acceptance: same seed → byte-identical output; summary of injected defects is printed.

**M2: Ingest.** Raw collections, batches, indexes, rejects. Acceptance: running ingest twice gives zero new inserts the second time; a test proves it.

**M3: Normalise.** Canonical `reservations`. Acceptance: tests for out-of-order updates, matching with and without `pmsConfirmationNumber`, vocabulary mapping; every reservation has lineage.

**M4: Metrics.** `daily_metrics` with all section 6.3 operators. Acceptance: metrics for a small fixture match hand-computed values; `docs/metrics.md` written; `explain` summaries saved.

**M5: Pickup.** Snapshot job and `/metrics/pickup` logic. Acceptance: replaying 30 days produces 30 snapshots per stay date in the horizon with correct deltas.

**M6: API.** All endpoints in section 7 with validation, pagination and API key. Acceptance: integration tests per endpoint.

**M7: Data quality.** All checks in section 6.5 with pass and fail tests. Acceptance: with defects ON the dashboard shows expected warnings; with defects OFF everything passes.

**M8: Docs and Metabase.** README quick start, decisions log, Metabase compose service and 3 documented dashboards. Acceptance: a stranger can run `npm run demo` and see results in under 5 minutes.

**M9: Stretch (pick at most one).**
- Natural-language questions about the metrics using Claude and the Claude Agent SDK, with the agent restricted to the read-only API.
- Export `daily_metrics` as Parquet/JSON to S3-compatible storage (MinIO locally) to mirror an AWS lake pattern.
- Change streams: trigger incremental metric refresh when canonical reservations change.
- Port one service to AWS Lambda.

---

## 11. Definition of done

- All milestones M0–M8 pass their acceptance criteria.
- `npm run lint`, `npm run typecheck` and `npm test` are green.
- The README quick start works on a clean machine.
- `docs/decisions.md` explains at least 6 decisions (embed vs reference, `$merge` vs on-demand, index field order, cents vs floats, raw/canonical split, matching rules) with the trade-offs.
- You can walk through the design and explain every pipeline stage without reading the code.
