# mongodb_hotel_data_hub

A small backend that ingests hotel data from several differently-shaped sources into MongoDB, builds one trusted reservations model, computes revenue-management metrics, checks data quality, and serves everything through a REST API and Metabase-ready collections.

See [SPEC.md](SPEC.md) for the full specification. All data is simulated.

## Quick start (5 minutes)

Prerequisites: Node.js >= 22 (`.nvmrc` pins 24) and Docker (macOS: `brew install --cask docker`, then start Docker Desktop).

```bash
nvm use                  # or any Node >= 22
npm install
cp .env.example .env     # defaults work as they are
docker compose up -d     # MongoDB 8, published on localhost:27018 (not 27017, see D14)
npm run demo             # generate -> ingest -> normalise -> metrics -> pickup -> dq, about 16 s
```

`npm run demo` builds its own database, **`hotel_hub_demo`**, dropping it first (it never touches `MONGO_DB`; the only
database the code is allowed to drop, D25). It prints a timing table and the data-quality result. Then look at the data:

```bash
MONGO_DB=hotel_hub_demo npm run serve                  # API on http://localhost:3000
curl -H "x-api-key: change-me" localhost:3000/dq/status
curl -H "x-api-key: change-me" "localhost:3000/metrics/daily?propertyId=prop_bcn_01&from=2026-11-01&to=2026-11-07"
```

Optional dashboards: `docker compose --profile metabase up -d`, then follow [docs/metabase.md](docs/metabase.md).

Demo options: `npm run demo -- --seed 7`, `--defects none` (every DQ check passes), `--defects duplicates,timezone`,
`--scale small`. The default run injects all defects, so the DQ result is `warn` on purpose (it matches `defects.json`).

Measured on a laptop (seed 42, default scale, 36,290 reservations): generate 1.2 s, ingest 7.7 s, normalise 2.4 s,
metrics 0.7 s (SPEC target: under 30 s), pickup 1.1 s, dq 2.9 s; whole demo 16 s.

Run the stages yourself against `MONGO_DB` (default `hotel_hub`) in this order, each safe to repeat:
`npm run generate -- --seed 42`, `ingest`, `normalise`, `metrics`, `pickup`, `dq`. Ingesting a different seed into a
database that already holds data **mixes the two**; the demo avoids that by starting empty.

Checks: `npm test` (starts from the same MongoDB), `npm run lint`, `npm run typecheck`, `npm run format`.

### Where to look

| What | Where |
|---|---|
| Spec and milestones | [SPEC.md](SPEC.md), progress log [PROGRESS.md](PROGRESS.md) |
| Why it is built this way | [docs/decisions.md](docs/decisions.md) (D1-D27) |
| KPI definitions | [docs/metrics.md](docs/metrics.md) |
| Query plans (`explain`) | [docs/explain/](docs/explain/) |
| Dashboards | [docs/metabase.md](docs/metabase.md) |

## Generate simulated data (M1)

```bash
npm run generate -- --seed 42                      # default scale (~36k reservations), all defects
npm run generate -- --seed 42 --defects none       # perfectly clean data
npm run generate -- --seed 42 --defects duplicates,timezone
npm run generate -- --seed 42 --scale small        # ~350 reservations, for tests
```

Flags: `--seed` (default 42), `--scale default|small`, `--defects all|none|<comma list>`,
`--as-of YYYY-MM-DD` (the fixed "now"), `--out <dir>` (default `data/seed-<seed>`).

Output (same seed gives byte-identical files):

| File | Content |
|---|---|
| `pms_reservations.ndjson` | PMS event stream, one `{batchDate, payload}` per line |
| `channel_bookings.ndjson` | OTA feed, same envelope |
| `rates.ndjson` | daily rates and comp set |
| `reference.json` | properties, room categories with inventory and channel room-type names, channels |
| `defects.json` | manifest: what was injected, with ids |

Defect keys: `duplicates, outOfOrder, lateCancel, priceMismatch, orphans, missingRef, badRecords, schemaDrift, freshnessGap, timezone`.

## Ingest into raw collections (M2)

```bash
npm run generate -- --seed 42
npm run ingest                      # reads data/seed-42 (or --seed N / --in <dir>)
```

Loads `properties` and `room_categories`, then each source into `raw_pms_reservations`,
`raw_channel_bookings` and `raw_rates`, with one record per delivery in `ingestion_batches` and
rejected records in `raw_rejects`. Safe to run twice: the second run inserts nothing and changes nothing.
Raw documents expire after `INGEST_TTL_DAYS` (default 90).

## Build canonical reservations (M3)

```bash
npm run normalise                   # raw -> reservations (about 2-3 s on the default dataset)
npm run explain                     # saves explain("executionStats") summaries to docs/explain/
```

Takes the latest version of every PMS reservation, matches it to the channel booking (by confirmation
number, else by a strict fallback rule), maps vocabularies and writes one document per reservation to
`reservations`, with `lineage` and `dq.flags`. Safe to run twice: the second run modifies nothing.
Matching rules and trade-offs: [docs/decisions.md](docs/decisions.md) D15-D19.

## Build metrics (M4)

```bash
npm run metrics                     # reservations -> daily_metrics (about 1 s on the default dataset)
```

Writes one `daily_metrics` document per property, stay date and channel (plus an `all` row per day) with rooms sold,
occupancy, ADR, RevPAR, a 7-day ADR average and a running revenue total. Stay dates less than 7 days old get `null`
ADR/RevPAR because late cancellations can still arrive. Safe to run twice: the second run changes nothing.
Distributions, cancellation rate and channel mix are functions in `src/metrics/breakdowns.ts` (used by the API in M6).
Definitions and measured numbers: [docs/metrics.md](docs/metrics.md); trade-offs: D20-D21.

## Build pickup snapshots (M5)

```bash
npm run pickup                      # replays the last 30 days of snapshots (about 1.3 s on the default dataset)
npm run pickup -- --from 2026-11-01 --to 2026-12-20 --horizon 90
```

Writes one `pickup_snapshots` document per property, snapshot day and stay date (90 days ahead): rooms and room revenue
on the books at the end of that day, reconstructed from `reservations`. Safe to run twice: the second run changes nothing.
The read side (`readPickup`: on the books today minus N days ago, `null` when unknown) is in `src/pickup/pickup.ts` and
backs `/metrics/pickup` in M6. Trade-offs: D22; definitions: [docs/metrics.md](docs/metrics.md).

## Serve the API (M6)

```bash
npm run serve                       # http://localhost:3000 (PORT in .env)
curl -H "x-api-key: change-me" "localhost:3000/reservations?propertyId=prop_bcn_01&limit=5"
```

Every endpoint except `/health` needs the `x-api-key` header (value from `API_KEY` in `.env`). The server refuses to
start with the default `change-me` unless `NODE_ENV=development` (the default). Errors always look like
`{ "error": { "code": "...", "message": "..." } }`. Dates are `YYYY-MM-DD` (UTC), ranges are inclusive and capped at 366 days.

| Endpoint | Parameters |
|---|---|
| `GET /health` | none, no key needed |
| `GET /properties` | none |
| `GET /reservations/:id` | one canonical reservation with lineage and `dq.flags` |
| `GET /reservations` | `propertyId` (required), `status`, `channel`, `checkInFrom`, `checkInTo`, `limit` (1-200, default 50), `cursor`; response has `nextCursor` (null on the last page) |
| `GET /metrics/daily` | `from`, `to` (required), `propertyId`, `groupBy=channel` |
| `GET /metrics/pickup` | `propertyId`, `from`, `to` (stay dates), `snapshotDate` (required), `days` (default 7); `null` = baseline unknown |
| `GET /metrics/channel-mix` | `from`, `to` (required), `propertyId` |
| `GET /dq/status` | latest result per check and the overall status (`unknown` until `npm run dq` has run) |
| `GET /dq/history` | `check` (required), `limit`, `before` (cursor) |

Design and trade-offs: [docs/decisions.md](docs/decisions.md) D23; query plans: [docs/explain/m6-api.md](docs/explain/m6-api.md).

## Data quality (M7)

```bash
npm run dq                          # runs the 8 checks as of 2026-12-20, stores them in dq_runs (about 3 s)
npm run dq -- --as-of 2026-12-21    # another simulated day: appends history
```

Checks: freshness, completeness, reconciliation, duplicates, schema drift, referential integrity, volume anomaly,
metric sanity. Each stores `{check, status, observed, threshold, sampleIds, ranAt}`; `/dq/status` and `/dq/history`
serve them. Re-running on the same `--as-of` replaces the same documents. With all generator defects on the result is
`warn` (matching `defects.json`); with `--defects none` every check passes. Rules and trade-offs: D24; plans:
[docs/explain/m7-dq.md](docs/explain/m7-dq.md).
