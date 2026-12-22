# PROGRESS

Living log. SPEC.md stays the source of truth; this file records what was built, what was decided,
and what later milestones must pick up. Full trade-offs are in [docs/decisions.md](docs/decisions.md) (D1-D27).

_Last updated: 2026-12-22, after M8._

## Status

| Milestone            | State | Evidence                                                                                                                      |
| -------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------- |
| M0 Scaffold          | Done  | lint, typecheck, tests green; smoke test pings MongoDB                                                                        |
| M1 Generator         | Done  | same seed gives byte-identical files (diff + test); defect summary printed                                                    |
| M2 Ingest            | Done  | second run inserts 0 and changes no document (test + full dataset)                                                            |
| M3 Normalise         | Done  | 35 tests; seed 42: 36,290 reservations, 0 invalid, second run 0 modified; answer key matched (see below)                      |
| M4 Metrics           | Done  | seed 42: 5,551 rows in 0.7 s; totals equal reservations (87,004 nights); fixture hand-computed; rerun hash identical          |
| M5 Pickup            | Done  | seed 42: 8,100 snapshot rows in 1.3 s; last snapshot = daily_metrics (270 days, 0 diffs); rerun hash identical                |
| M6 API               | Done  | 9 endpoints, 25 integration tests; keyset pagination (64 keys for 51 rows on a deep page); live smoke run on seed 42          |
| M7 Data quality      | Done  | 8 checks, 146 tests; seed 42 defects on = warn (matches defects.json), defects off = all pass                                 |
| M8 Docs and Metabase | Done  | `npm run demo` 16 s on a fresh database; Metabase compose profile starts and registers its MongoDB driver; README quick start |

Checks at last run: `npm run lint`, `npm run typecheck` clean; 146 tests pass (9 files).

## What exists

- **Tooling:** TypeScript strict (ESM, `noUncheckedIndexedAccess`), ESLint (`no-explicit-any` as error), Prettier, Vitest against real MongoDB, Zod-validated config, pino logger.
- **Generator** (`src/generator/`): seeded PRNG, clean "truth" world, three source builders, ten switchable defects, `defects.json` manifest. Default scale: 36,290 reservations, about 2 s.
- **Ingest** (`src/ingest/`, `src/db/indexes.ts`): raw collections, immutable batch docs, rejects collection, reference data, indexes in code. Full dataset: about 4 s.
- **Normalise** (`src/normalise/`): `canonical.ts` (pure mapping, matching, build), `normalise.ts` (aggregations + bulkWrite), `cli.ts`. Full dataset about 2-3 s.
- **Metrics** (`src/metrics/`): `dailyMetrics.ts` (pipeline + `$merge`, user wrote draft 1), `breakdowns.ts` (`$facet`/`$bucket`, channel mix), `types.ts`. Definitions: docs/metrics.md.
- **Pickup** (`src/pickup/`): `snapshots.ts` (per-day pipeline + `$merge`), `pickup.ts` (`readPickup`), `types.ts`, `cli.ts`. At the user's request ("do everything needed") Claude wrote both first drafts; the learning checkpoint was waived for M5.
- **API** (`src/api/`): `app.ts` (factory), `server.ts` (`npm run serve`), `middleware.ts`, `params.ts`, `errors.ts`, `routes/*`. Decisions: D23.
- **Commands working:** `npm run serve`, `npm run generate`, `npm run ingest`, `npm run normalise`, `npm run metrics`, `npm run pickup`, `npm run dq`, `npm run demo`, `npm run explain`, `npm test`, `npm run lint`, `npm run typecheck`, `npm run format`.
- **Demo** (`src/demo/`): `demo.ts` (`runDemo`, drop guard), `cli.ts`. `npm run demo` works (D25). `src/ingest/directory.ts` is shared with the ingest CLI.
- **DQ** (`src/dq/`): `checks.ts` (8 checks, `CHECKS` registry), `run.ts` (`runDq`), `cli.ts`, `types.ts` (thresholds).
- **Collections that exist:** `properties`, `room_categories`, `raw_pms_reservations`, `raw_channel_bookings`, `raw_rates`, `raw_rejects`, `ingestion_batches`, `reservations`, `daily_metrics`, `pickup_snapshots`. `dq_runs` (one doc per check per simulated day, D24).

## Decisions made (summary; see docs/decisions.md)

| #   | Decision                                                                                                                                        |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Node `engines >=22`, `.nvmrc` 24 (dev machine runs 26)                                                                                          |
| D2  | Official driver, no Mongoose                                                                                                                    |
| D3  | Zod-validated typed config; default `API_KEY=change-me`                                                                                         |
| D4  | Tests hit a real MongoDB, one throw-away database per test file                                                                                 |
| D5  | Generator builds clean truth, derives sources, injects defects afterwards; per-defect RNG streams                                               |
| D6  | Own mulberry32 PRNG; fixed `--as-of` date (2026-12-20), never `new Date()`                                                                      |
| D7  | Sources are NDJSON envelopes `{batchDate, payload}`                                                                                             |
| D8  | Channel feed gets `hotelCode` and `modifiedAt`; `totalPrice` = room nights, tax included; no-show is `Canceled` in PMS                          |
| D9  | Bad records are extra corrupted copies next to a clean original                                                                                 |
| D10 | Raw doc = `{sourceId, payload, _ingest{...}}`; hash of key-sorted JSON                                                                          |
| D11 | Ingest = upsert with `$setOnInsert`; batch docs immutable (first load only)                                                                     |
| D12 | Rejects in their own collection `raw_rejects`                                                                                                   |
| D13 | Ingest validation minimal and tolerant; drift is a DQ finding                                                                                   |
| D14 | Compose publishes MongoDB on host port **27018**                                                                                                |
| D15 | Normalise = aggregation for latest version + pure TS for matching; `bulkWrite` replaceOne, not `$merge`; `updatedAt` from source, never `now()` |
| D16 | Latest PMS version via index-backed `$sort`+`$group $last` (DISTINCT_SCAN); channel via `$dateFromString` (collscan)                            |
| D17 | Match by number; fallback only if number missing and exactly one candidate (property, dates, category, channel, price within 0.5%)              |
| D18 | PMS authoritative; disagreements become `dq.flags`; `channelRef` omitted (not null) when unmatched                                              |
| D19 | `reservations` indexes and field order; partial `confirmed` index open point for M4                                                             |
| D20 | M4 definitions: static inventory denominator, `all` row, maturing = 7 days, partial index widened to sold statuses                              |
| D21 | `$group` fan-out instead of `$facet`; stale-row removal; range window; partial index does not speed the full rebuild                            |
| D22 | Pickup reconstructed from `reservations`; cancel time = `updatedAt`; zero rows via `$densify`; null for unknown baseline                        |
| D24 | DQ: one function per check; `ranAt` = as-of and `_id` = check\|day (idempotent); trend-tolerant volume band                                     |

## Left over for later milestones

### M3 results (seed 42, all defects) and what later milestones inherit

- 36,290 reservations (= truth), 5,550 cancelled (= truth), every one with lineage; 0 invalid raw docs; 0 negative lead times.
- Matched: 23,525 by number, 1,443 by fallback. Channel bookings left unmatched: 450 = 381 injected channel-only orphans + 69 keyless bookings that are beyond price tolerance or ambiguous.
- Flags: 744 `channel_price_beyond_tolerance` (of 798 injected; the other 54 sit in unmatched bookings and are only visible from the PMS side as `pms_missing_in_channel`), 419 `pms_missing_in_channel` (350 injected + 69 above), 446 `no_show`, 0 `booked_at_mismatch`.
- **M7:** channel-only orphans are not in `reservations`; compute them as raw channel `bookingRef`s absent from `reservations.keys.channelRef`. `channel_status_mismatch` is 0 on the final state because late cancellations do arrive in PMS eventually; a freshness-style "cancel not yet received" check would need the batch dates.
- **M4:** reservations have `nightly[]` (room net per night) and `status`; "rooms sold" needs confirmed + started + processed, but the SPEC partial index covers only `confirmed` (D19 open point). Cancelled reservations keep their nightly rows, so filter on status.
- Not tested at scale beyond the default dataset; normalise holds the latest versions in memory (about 36k + 25k docs).

### M4 results and what later milestones inherit

- Cancellation rate counts by _final_ status; "cancelled so far" needs the replay in M5. `channelMix` and `reservationBreakdowns` take `{propertyId?, from, to}`, ready for the M6 API.
- M7 metric-sanity check: occupancy max on seed 42 is 0.9615 (no over-100%); 1,170 rows are maturing (null ADR).
- `daily_metrics` has no row for days without sales; the API should not read a missing day as 0.
- Rebuild assumes one writer (D21).

### M5 results and what later milestones inherit

- `readPickup(db, {propertyId?, from, to, snapshotDate, days})` returns `PickupRow[]`, ready for `/metrics/pickup` (M6). Without `propertyId` it cannot use the index prefix; the API should default or require it.
- Cancel time is `updatedAt` (D22), an approximation. A freshness-style "cancel not yet received" check (M7) still needs batch dates.
- The replay is reconstructed, so it shows pace as it truly was, not what we knew on the day.
- Rebuild assumes one writer (D21). No index serves the per-day build (collscan, 39 ms); fine at this size.

### M6 results and what later milestones inherit

- **M7:** write `dq_runs` documents as `{check, status: pass|warn|fail, observed, threshold, sampleIds, ranAt}`; `/dq/status` and `/dq/history` already read them (check names are free text; history pages on `ranAt`). Index `idx_check_ranat` exists.
- `/reservations` requires `propertyId`; a rare `status` filter scans more (D23). New index `idx_property_checkin_id`.
- The API is read-only and has no rate limiting, CORS or OpenAPI (not in SPEC).
- Not covered by tests: `server.ts` itself (smoke-run by hand: starts, `/health` ok, refuses default key with `NODE_ENV=production`).

### M7 results and what later milestones inherit

- Seed 42 defects on: freshness warn (`rates:2026-10-30`), completeness warn (419 PMS-only, 450 channel-only), reconciliation warn (744), duplicates warn (raw 1.9%), schema drift warn (+loyaltyTier, +categoryId, -roomCategoryId, 658 rejects), the other three pass. Overall `warn`.
- **M8:** `npm run demo` should run `dq` last; the README should mention `--as-of`. Metabase can read `dq_runs` directly (`observed` is a free-form object, so a status board should use `check`, `status`, `ranAt`).
- Limits: no check for "cancel not yet received" (needs batch dates, see M3/M5 notes); expected-field lists in `checks.ts` duplicate `src/ingest/schemas.ts`; a scratch database `hotel_hub_scratch_dq` was created on the dev MongoDB while testing and can be dropped by the owner.

### M7 inputs (kept for reference)

- `defects.json` is the answer key: compare DQ findings with injected ids, per defect.
- Freshness gap: source and date are in the manifest. Raw duplicate rate: from `ingestion_batches` (`duplicates / received`). Reject rate: `raw_rejects`.
- Reconciliation tolerance is 0.5%; the generator injects mismatches both within and beyond it (`beyondTolerance` ids in the manifest).
- Acceptance: defects ON shows the expected warnings, defects OFF passes everything (the generator guarantees clean data and the capacity ledger prevents over-100% occupancy).

### M8 Docs and Metabase (done; notes kept)

- `npm run demo` must use a fresh database. It is the one place a drop is allowed and it must be clearly named. Ingesting a different seed into an existing database **mixes data**.
- Quick start must mention port 27018 and that Docker Desktop was installed with `brew install --cask docker` (needs a password).
- Document the measured performance numbers (generate about 2 s, ingest about 4 s; the metrics target is under 30 s).

## Known limitations and simplifications

- Ingest assumes input is sorted by `batchDate` (the generator guarantees it). A date split across the file would record only the first group's counts in its batch doc (D11).
- Daylight saving is approximated as April-October. Lisbon in winter is UTC+0, so the timezone defect never applies there then.
- `lateCancel` delays only the PMS cancellation; the channel feed reports it on time, which also creates a PMS/channel status disagreement.
- A same-day booking (lead time 0) that is cancelled can be cancelled after the check-in midnight.
- Raw docs and rejects expire after `INGEST_TTL_DAYS` (default 90) counted from real ingestion time.
- A TTL change is applied with `collMod`; other index option changes would need a manual fix.

## Environment notes

- Docker Desktop installed via Homebrew; MongoDB 8 container on `localhost:27018`.
- A native `mongod` also runs on `localhost:27017` (not part of this project; do not point the project at it). Early M0/M2 runs wrote a `hotel_hub` database into it by mistake; it can be dropped by the owner.
- `data/` (generated files) and `.env` are gitignored.

## M8 results

- `npm run demo` (seed 42, all defects): generate 1.2 s, ingest 7.7 s, normalise 2.4 s, metrics 0.7 s, pickup 1.1 s, dq 2.9 s, total 16 s; DQ overall `warn`. With `--defects none`, all pass (test at default scale).
- Metabase: compose profile `metabase` on port 3001 (D26). Verified end to end: container starts, connects to `mongo:27017`, and dashboard 1 "Revenue by month and property" is built and documented (native pipelines + `property` variable; screenshot in `docs/img/dashboard-revenue.png`). **Not built (prospect):** dashboard 2 "Pickup, next 30 days" and dashboard 3 "Data-quality status board"; `docs/metabase.md` holds untested recipes for them. SPEC §10 asks for 3 documented dashboards, so M8 is complete except these two.
- Added D27 (embed/reference, cents, pre-aggregation), which SPEC section 11 requires but earlier milestones never wrote down; the decisions file ends with an index of the six required topics.
- Not done: M9 stretch (not requested).
