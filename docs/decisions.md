# Design decisions

## D1. Node version: `engines >=22`, `.nvmrc` 24

- **Decision:** require Node >=22 (an LTS line) and pin `.nvmrc` to 24 (current LTS).
- **Trade-off:** developing on a newer non-LTS Node (26) works, but CI and others should use LTS; `engines` is a floor, not a pin.

## D2. Official `mongodb` driver, no Mongoose

- **Decision:** explicit pipelines and indexes with the native driver.
- **Trade-off:** no schema/model layer for free, so validation is done with Zod at the edges; in exchange every query is visible and explainable.

## D3. Zod-validated typed config

- **Decision:** `src/config.ts` parses env vars once and fails fast on bad values.
- **Trade-off:** defaults are dev-friendly (`API_KEY=change-me`); the API milestone must refuse to start with that default outside dev.

## D4. Tests run against a real MongoDB

- **Decision:** Vitest hits Docker Compose MongoDB using dedicated `*_test` database names (per SPEC).
- **Trade-off:** slower and needs Docker, but aggregation and index behaviour is exactly what this project is about, and mocks would hide it.

## D5. Generator builds a clean "truth" first, then derives sources and injects defects

- **Decision:** `buildWorld` creates clean reservations (with a capacity ledger so rooms are never oversold). PMS, channel and rates payloads are derived from it; defects are injected into the _deliveries_, never the truth. `defects.json` lists every injected id.
- **Trade-off:** more code than corrupting data inline, but (a) with defects OFF the data is provably consistent, (b) M7 can compare "what DQ found" against "what was injected", (c) each defect has its own RNG stream, so enabling one never changes the base data.

## D6. Own seeded PRNG (mulberry32), fixed "as-of" date

- **Decision:** ~20 lines in `rng.ts` instead of a dependency; `Math.random()` and `new Date()` are never used. "Now" is `--as-of` (default 2026-12-20).
- **Trade-off:** statistical quality is "good enough for simulation", not cryptographic. Byte-identical output across machines and days.

## D7. Sources are NDJSON envelopes `{batchDate, payload}`

- **Decision:** one file per source, one delivery per line. `batchDate` is when the payload was delivered (not part of the source payload). Duplicates, out-of-order and late data are therefore just lines. Ingest (M2) groups by `batchDate`; M5 replays history day by day by the same field. The first batch is a backfill for anything older than the history start.
- **Trade-off:** 75k PMS lines (~47 MB) at default scale, but streaming-friendly and diff-friendly. Rates are NDJSON too, not CSV.

## D8. Channel feed: two small additions and one interpretation of the spec

- **`hotelCode`** was added to channel payloads. SPEC 4.2 has no property field, yet the fallback matching rule needs a property. Mapping lives in `reference.json`.
- **`modifiedAt`** was added so the channel feed has an update timestamp for cancellations.
- **`totalPrice.amount`** = room nights only, **tax included**, as a decimal. The SPEC example (435.00 for 3 x 145.00 net) contradicts its own prose ("including tax"); the prose was followed. Extras are not in the channel total, so reconciliation compares PMS room net + tax with it.
- No-show: the channel says `no_show`; the PMS says `Canceled` (it has no no-show state). Both count as cancelled for metrics.

## D9. Bad records are _extra_ corrupted copies

- **Decision:** missing fields / wrong types are injected as additional deliveries next to the clean original, not by corrupting the only copy.
- **Trade-off:** realistic enough ("a faulty re-send") and ingest rejects can be tested without destroying truth, so canonical data stays recoverable with defects ON. A truly lost record is modelled separately by the orphan defects.

## D10. Raw document shape and payload hash

- **Decision:** raw docs are `{sourceId, payload, _ingest:{source, batchId, batchDate, ingestedAt, payloadHash}}`. `payload` is stored exactly as received. `payloadHash` is sha256 of the payload with keys sorted recursively.
- **Trade-off:** one extra nesting level (`payload.x` in queries) in exchange for never mixing source fields with our metadata. Hashing sorted JSON means a source that merely reorders keys is not treated as a new version.

## D11. Idempotent ingest = upsert with `$setOnInsert`, and immutable batch records

- **Decision:** each record is an `updateOne` upsert filtered on (`source`, `sourceId`, `payloadHash`) with only `$setOnInsert`. `upsertedCount` = inserted, `matchedCount` = duplicates. `ingestion_batches` has one doc per (source, batchDate), `_id = "<source>:<batchDate>"`, written with `$setOnInsert` too.
- **Trade-off:** a re-run changes nothing, not even `ingestedAt`, so "first delivery wins" and the DB stays byte-identical. The cost is that a re-run is visible only in the command output, not as a new DB document; batch counts describe the first load of that batch. A redelivered identical payload is counted as a duplicate in the _later_ batch but not stored twice. If a crash interrupts a batch, the re-run inserts the rest but the batch doc keeps the counts from its first (interrupted) write; acceptable for a simulated pipeline.

## D12. Rejects go to their own collection `raw_rejects`

- **Decision:** records failing the minimal check (or unparseable lines) are upserted into `raw_rejects` with `reason`, the payload (or raw line), and `batchId`. Unique on (`source`, `batchId`, `payloadHash`), with the same TTL as raw.
- **Trade-off:** a separate collection (rather than an array on the batch doc) keeps batch docs small and rejects queryable and indexable, and avoids the 16 MB document limit if a source goes wrong.

## D13. Validation at ingest is deliberately minimal and tolerant

- **Decision:** reject only what is structurally unusable (missing key/id, wrong types, bad dates, unknown PMS state). Unknown extra fields, the renamed `categoryId`, new `loyaltyTier` and a missing `pmsConfirmationNumber` are accepted.
- **Trade-off:** schema drift and missing links are data-quality findings (M7), not ingest failures, so raw keeps everything we can still interpret. The risk is that a _new_ kind of bad data passes ingest and surfaces later, which is the job of the DQ checks.

## D14. Compose publishes MongoDB on host port 27018

- **Decision:** `27018:27017`, and `MONGO_URI` defaults to `localhost:27018`.
- **Why:** a native `mongod` was already listening on `localhost:27017` on the dev machine, so the driver silently connected to that instead of the container. A non-default port removes the ambiguity for anyone with a local MongoDB.

## D15. Normalise is a hybrid: aggregation for "latest version", TypeScript for matching and mapping; `bulkWrite`, not `$merge`

- **Decision:** two aggregations pick the latest version per source id (PMS by `payload.updatedUtc`, channel by the parsed `modifiedAt`). Matching, vocabulary mapping and building the document are pure TypeScript functions (`src/normalise/canonical.ts`). Output is written with `bulkWrite` of `replaceOne` upserts by `_id`.
- **Trade-off:** the fallback match needs candidate sets and "exactly one, no competitors" logic, which is unreadable as one pipeline and cannot be unit-tested without a database. In memory it is 36k rows (about 2-3 s end to end). `$merge` would keep everything server-side and scale beyond memory, but it cannot express this rule; it stays the plan for M4 metrics, where the work _is_ an aggregation. If data grew 100x, the matching would move to per-property or per-month slices.
- **Idempotency:** the document is a pure function of raw. `updatedAt` is the newest source timestamp, never `now()`, so `replaceOne` with identical content is a no-op (`modifiedCount` 0). Proven by a test and on the full dataset (0 inserted, 0 modified, 36,290 unchanged).
- Reservations are never deleted by normalise. If raw expires (TTL) the canonical document stays; rebuilding from raw only updates what raw still has.

## D16. Latest version: sort by the index, group with `$last`

- **PMS:** `$sort {sourceId, payload.updatedUtc}` then `$group {_id: sourceId, $last}`, backed by index `idx_latest_version`. MongoDB turns this into a DISTINCT_SCAN: 36,290 keys examined for 72,548 raw docs (`docs/explain/m3-normalise.md`). ISO-8601 strings with a fixed `Z` sort chronologically, so no date conversion is needed.
- **Channel:** timestamps carry local offsets (`+01:00`), so string order is wrong (a test proves it). `$dateFromString` converts to an instant first; that computed sort key cannot use an index, so it is a collection scan (about 150 ms for 30k docs). Accepted: adding a stored UTC field to raw would break "payload exactly as received" (D10).
- Out-of-order delivery and late cancellations therefore resolve by the source's own update time, not arrival order.

## D17. Matching rules PMS <-> channel

1. **Primary:** channel `pmsConfirmationNumber` equals PMS `number`.
2. **Fallback, only when the number is missing:** same property (channel `hotelCode` -> property), same check-in and check-out, same room category (channel `roomType` -> category), same channel, and room price within the tolerance (0.5%, same as the DQ reconciliation). Matched only if **exactly one** PMS reservation fits and no other booking competes for it; otherwise left unmatched.
3. **A number that is present but unknown is not retried** with the fallback: it is an orphan. (Safer: a typo should not silently attach to a similar stay.)
4. The fallback adds "same channel" to the SPEC list of attributes. It costs nothing and removes most ambiguity (a Booking.com and an Expedia stay on the same dates are different bookings).

- **Trade-off:** a missing-number booking whose price is beyond tolerance is left unmatched (flagged on the PMS side, `pms_missing_in_channel`) rather than guessed. On seed 42: 1,443 fallback matches, 43 no-candidate and 26 ambiguous among the keyless real bookings. Loosening the price tolerance would match more but risks wrong links; a wrong link is worse than a flagged gap.
- **Orphans:** PMS-only bookings are still reservations (flag `pms_missing_in_channel`). Channel-only bookings are **not** canonical (nothing to attach to); they are derivable as "raw channel bookings whose `bookingRef` is not in `reservations.keys.channelRef`" and reported in the command output. M7's completeness check should compute them the same way, so no extra collection is needed.

## D18. Source of truth per field, and `dq.flags`

- PMS is authoritative for status, dates, money and guests (richer, and it receives the late cancellation). The channel contributes `keys.channelRef` and is cross-checked. Disagreements are recorded, never silently resolved: `channel_price_beyond_tolerance`, `channel_status_mismatch`, `booked_at_mismatch`, `channel_matched_by_fallback`, `no_show`, `pms_missing_in_channel`, plus `unknown_room_category`, `unknown_channel`, `unknown_property`, `unknown_item_type`, `nights_mismatch`.
- `lineage` = `pmsBatchId`, `channelBatchId` (null when unmatched), `schemaVersion` (2 when the payload carries the renamed `categoryId`, read from the payload, not the drift date) and `matchedBy`.
- `keys.channelRef` is **omitted**, not `null`, when unmatched: a sparse unique index still indexes `null`, so a null would make a second unmatched reservation violate uniqueness.
- Time is UTC throughout: `bookedAt` is the PMS `createdUtc`, and the channel's local-offset `bookedAt` is converted and only used as a cross-check. `leadTimeDays` is a UTC calendar-day difference, so a booking made just after local midnight (previous day in UTC) is consistent.

## D19. `reservations` indexes

- `idx_property_checkin_status` `{propertyId, checkIn, status}`: equality, then sort/range, then status. Status is last because it is low-cardinality and optional: one scan returns rows already sorted by `checkIn`; with status in front, "all statuses" queries could not use it. Cost: a status filter is applied inside the index scan, not used to skip ranges.
- `uniq_channel_ref` unique + sparse on `keys.channelRef`: one reservation per channel booking, lookup by booking reference.
- `idx_confirmed_by_checkin` partial (`status: "confirmed"`) as in SPEC 5.3: the planner picks it for confirmed queries (151 of 36k docs on seed 42).
- **Open point for M4:** "rooms sold" counts confirmed, started **and** processed. A partial index on `confirmed` alone only helps future stays. If M4 needs the full sold set, change the partial filter to `status: {$in: [...]}` (check support on the target MongoDB version) or drop it.

## D20. M4 metric definitions and the sold-stays index

- **Inventory denominator:** `room_categories.roomsAvailable` summed per property (static). Alternative: `raw_rates.roomsAvailable` per day and category, which would allow day-specific closures but needs a rates-to-stay-date join and is itself a source with defects. Trade-off: we cannot model out-of-order rooms; acceptable because the simulator has constant inventory.
- **Grain:** one `daily_metrics` doc per (property, stayDate, channel) plus a `channel: "all"` row. Channel rows use the property inventory as denominator, so channel occupancies add up to the total. Trade-off: the `all` row is redundant (derivable), but it spares API and Metabase from re-aggregating, and ADR is not additive across channels.
- **Maturing:** stay dates within 7 days of `asOf` (`MATURING_DAYS`) get `adr`/`revpar` = `null`, because late cancellations can still arrive. `adr` is also `null` when `roomsSold = 0`. Counts (`roomsSold`, `roomNet`) stay numeric and carry `maturing: true`.
- **Money:** `adr` and `revpar` are rounded integer cents.
- **Index:** `idx_confirmed_by_checkin` (confirmed only) is replaced by `idx_sold_by_checkin`, partial on `status in [confirmed, started, processed]`, so the metrics scan can use it for past stays too. The old index is dropped by name on startup (an index, not a collection).
- **Cancellation rate** has a different grain (booking date, not stay date), so it lives outside `daily_metrics` (see the `$facet` query).

## D21. How `daily_metrics` is built

- **`$group` fan-out instead of `$facet`.** The first draft produced channel rows and the `all` row with a `$facet` (two grouping branches). A `$facet` returns everything as one document (16 MB limit), which would break on a longer history or more properties. Now: `$group` per (property, night, channel), `$group` per (property, night) that pushes the channel rows and totals, then `$unwind` the rows plus a synthetic `all` row. Same single pass, no size cap. `$facet` is kept where it fits: three small breakdowns over one filtered scan (`reservationBreakdowns`).
- **Stale rows.** `$merge` only inserts or replaces, so a day that disappears (all its reservations cancelled) would keep an old row. The build first collects the ids the pipeline produces, merges, then deletes every `_id` not in that set. Cost: the pipeline runs twice (0.7 s total on seed 42). Alternative: stamp rows with a run id (not deterministic) or merge into a staging collection (an extra collection). Assumes a single writer.
- **Window frame.** The 7-day ADR average uses a `range` window in days, not a `documents` window, because days without sales have no row; a positional frame would span more than 7 days.
- **Maturing.** `$dateDiff(stayDate, asOf, day) < 7` (including future dates): ADR, RevPAR and the ADR average are `null`; counts stay. `asOf` is passed in, so re-runs are identical.
- **Unknown inventory** gives `roomsAvailable`, `occupancy`, `revpar` = `null`, never 0.
- **`idx_sold_by_checkin` (D20) in practice.** `explain` shows the full rebuild is a COLLSCAN: 85% of reservations are sold, so the partial index would not help. It does serve range queries on sold stays. It is kept because SPEC 5.3 asks for a partial index and it is cheap, but it is not what makes M4 fast; at this size the rebuild takes 0.7 s without it.
- **Cancellation rate** is grouped by booking month (`bookedAt`) and counts a reservation as cancelled by its _final_ status. A "cancelled so far" view needs the cancel timestamp (M5 replay).

## D22. Pickup snapshots: reconstructed from `reservations`

- **Replay by reconstruction, not re-ingestion.** For snapshot day S a reservation is "on the books" if `bookedAt` is on or before S and it was not cancelled on or before S. One aggregation per day over `reservations`, no day-by-day re-run of ingest or normalise. Trade-off: we do not reproduce what the system actually knew on S (a cancellation that reached us late is placed at its true time, as if known at once). That is the right view for pace analysis, but it is not an audit log. Alternative: replay raw batches by `batchDate` (exact, but 30 full pipeline runs and a normalise that depends on "now").
- **Cancel time = `updatedAt` of a cancelled reservation** (D15: from the source, the PMS `updatedUtc`, or a later channel `modifiedAt`). It is an approximation: any later change would move it. Alternative: a dedicated `cancelledAt` in the canonical model, which changes the data model, so not done without a decision. A same-day booking and cancellation never appears in any snapshot.
- **"End of day S":** a booking made on S counts, a cancellation made on S already removes it. Snapshots are therefore comparable day to day and the last snapshot equals `daily_metrics` (checked on seed 42: 270 stay dates, 0 differences).
- **Zero rows, not gaps.** Every stay date in `[S, S + horizon)` has a row per property, also with 0 rooms (`$unionWith properties` guarantees a partition, `$densify` fills the days). "0 on the books" is a known fact; "no row" means "no snapshot", and the pickup read returns `null` for it (stay date beyond the baseline's horizon, or no snapshot that day). Cost: rows for empty days (8,100 rows for 30 days; 270 per day).
- **Grain and key:** one document per (property, snapshotDate, stayDate), `_id` = `property|snapshot|stay`, so `$merge` replaces and a re-run is identical. Unique index `{propertyId, stayDate, snapshotDate}` (as SPEC 5.3: equality, range, then the snapshots compared; a pace curve of one stay date is one index range).
- **One aggregation per snapshot day, looped in TypeScript.** Fanning every reservation night out over all snapshot days at once would multiply documents by the number of days. The loop keeps memory flat. Cost: 30 collection scans (39 ms each, no index starts with `bookedAt`); acceptable at this size.
- **Stale rows:** rows of a snapshot day outside the current horizon (smaller horizon on a re-run) are deleted. Assumes one writer (D21).
- **Pickup is a read of two snapshots**, not a computation over reservations: `$group` with `$cond` picks each side; the number of rows per side tells a 0 from an unknown baseline.

## D23. REST API (M6)

- **Express 5 + Zod, app factory.** `createApp(db, {apiKey, log})` builds the app without listening; `server.ts` listens. Tests drive the app with `supertest` (dev dependency, no port needed). Express 5 forwards rejected promises from async handlers to the error handler, so there are no try/catch blocks in routes.
- **Auth.** `x-api-key` on everything except `/health` (a probe must work without secrets). Both sides are hashed before `timingSafeEqual`, so length and content do not leak through timing. `npm run serve` refuses to start with the default `change-me` unless `NODE_ENV=development` (D3). The check is in the server entry point, not in `createApp`, so tests can use any key.
- **Strict query schemas.** `z.strictObject`: an unknown parameter (a typo like `propertyID`) is a 400, not silently ignored. Dates are `YYYY-MM-DD` only, checked for real calendar dates (`2026-02-31` is rejected) and read as midnight UTC. `from`/`to` are inclusive for the user; `channel-mix` converts to the `[from, to)` its function expects. Metrics ranges are capped at 366 days so one request cannot ask for unbounded work.
- **Errors** always `{ "error": { "code", "message" } }`: `validation_error` 400, `unauthorized` 401, `not_found` 404, `internal_error` 500 (details only in the log).
- **`/reservations` keyset pagination on `(checkIn, _id)`.** The cursor is an opaque base64url of the last row's `(checkIn, _id)`; the query fetches `limit + 1` rows, so "is there a next page" needs no count. `propertyId` is **required**: it is the equality prefix of the serving index, and a cross-property list would need a different index. Alternative considered: order by `_id` only (simpler cursor), but check-in order is what a user wants, and `_id` alone would not use the existing index.
  - New index `idx_property_checkin_id` = `{propertyId, checkIn, _id}`. `idx_property_checkin_status` cannot serve this sort: `status` sits between `checkIn` and `_id`, and `_id` is not in it. Cost: one more index on `reservations` (rebuilt wholesale by normalise).
  - **The cursor condition is a range plus `$nor`, not `$or`.** The textbook form `checkIn > c OR (checkIn = c AND _id > i)` made MongoDB run two index scans and an in-memory SORT (seen with `explain`). `checkIn >= c AND NOT (checkIn = c AND _id <= i)` is one index range; the `$nor` only filters rows tied at `c`.
  - `status` and `channel` filters are applied on the fetched documents. A common status stays cheap (deep page, `processed`: 64 keys for 51 rows). A rare one scans until it has found enough rows, bounded by the property's remaining reservations; the planner may pick `idx_property_checkin_status` plus a top-k sort when that is cheaper. Alternative: an index with `status` first, not added until a measured need.
- **`/metrics/daily`** returns the `all` row per day by default and the channel rows with `groupBy=channel` (the `all` row would double count). Days without sales have no row and are absent, not 0 (M4 note). `propertyId` is optional here (5.5k rows in total).
- **`/metrics/pickup`** requires `propertyId` (M5 note: no index prefix without it), `snapshotDate`, and `days` (default 7). `null` pickup means "baseline unknown" and is passed through unchanged.
- **`/dq/status`, `/dq/history`** are built against the SPEC 6.5 record shape before M7 writes any data. `dq_runs` has the `(check, ranAt desc)` index. Status = newest run per check (`$sort` in index order, `$group $first`); overall = worst status, and **`unknown` when there are no results** (an empty collection must never read as "pass"). History pages by range on `ranAt` (`before=<last ranAt>`); this assumes one run per check per millisecond, true because runs are sequential.
- **Request log:** a few lines of middleware with pino instead of `pino-http` (no extra dependency for one log line).
- **Not done:** rate limiting, CORS, response caching, OpenAPI. None is required by SPEC; mention if you want any.

## D24. Data-quality checks (M7)

- **One typed function per check** (`src/dq/checks.ts`), each returning `{status, observed, threshold, sampleIds}`; `runDq` adds `check` and `ranAt` and stores one `dq_runs` document per check. A check that throws is stored as `fail` with the error message, so one broken check never hides the other seven. Thresholds live in one object (`THRESHOLDS`) and every stored result echoes the ones it used.
- **Idempotent, deterministic history.** `ranAt` is the simulated `--as-of` (default 2026-12-20, as D6), and `_id` is `check|yyyy-mm-dd`. Running again on the same data replaces the same documents (test: identical before and after); running with a later `--as-of` appends history. Trade-off: no wall-clock run time and at most one result per check per simulated day. Alternative: `ranAt = now()` with a new document per run, which breaks CLAUDE.md's idempotency rule and makes tests non-deterministic.
- **Reuse what normalise already knows.** Completeness (PMS side) and reconciliation read `dq.flags` and `dq.channelPriceDiffPct` set in M3 (D18), so the matching rules exist in one place. The channel side of completeness cannot: orphan bookings never became reservations, so a `$group` on raw bookingRefs plus a `$lookup` into `reservations.keys.channelRef` (unique sparse index) finds them.
- **Statuses:** freshness `fail` if a source's last batch is older than 24 h (relative to as-of) or never arrived, `warn` for a silent day inside the history. Completeness and reconciliation `warn` up to 5% of the population and `fail` above. Raw duplicates only `warn` (ingest handles them by design); canonical duplicate keys `fail`. Drift and rejects `warn`. Referential integrity `fail`. Metric sanity `fail` above 100% occupancy (or no rows at all), `warn` for ADR outside 20-1000 EUR.
- **Reconciliation amount is approximate:** |diff %| of room net revenue, because the canonical document does not store the gross room total the diff was measured against.
- **Schema drift = field-set scan** of raw payloads (`$objectToArray`, `$unwind`, `$group` per key with first/last batch date). Unknown keys are drift; an expected key whose last sighting is over 7 days before the source's last batch is "vanished" (a rename). The 7-day margin avoids noise from rare fields. The expected-field lists in `checks.ts` must be kept in step with `src/ingest/schemas.ts`.
- **Volume anomaly uses a trend-tolerant band.** A plain mean ± 3σ over 14 days flagged six healthy days on clean data, because the booking curve ramps up by design (about 1 booking a day early in the data, about 70 by December). The band is now mean − max(3σ, 90% of mean) to mean + max(3σ, 150% of mean), and days with an expected count under 10 are not judged. It still catches a near-zero day or a spike above 2.5× the mean; it will miss subtle shifts. The last day is excluded (may be partial).
- **Found by tests:** BSON orders `null` below numbers, so `{$lt: ['$occupancy', 0]}` is true for a null occupancy; the metric-sanity check now guards with `$ne: null`. Group output order from `$group` is not deterministic, so drift findings are sorted before they are stored.
- **Acceptance** (SPEC 10, M7): seed 42, defects on, default scale: freshness flags `rates:2026-10-30` (the manifest's gap), schema drift names `loyaltyTier`, `categoryId` and `-roomCategoryId` and counts the 658 rejects, reconciliation finds 744 outliers (every sampled id is in the manifest's `beyondTolerance`), completeness finds 419 PMS and 450 channel-only. Defects off, default scale: all 8 checks `pass`. Defects ON gives `warn` overall, never `fail`; volume anomaly has no matching injected defect and passes in both runs.
- **Small scale is not enough for the acceptance runs:** the generator's gap day (2026-10-30) lies before the small window, and at small scale the channel feed legitimately has a quiet day (freshness warns, correctly by definition). The defects-off acceptance test therefore runs at default scale (about 8 s).

## D25. `npm run demo` owns a separate database and is the one place a drop is allowed (M8)

- The demo always writes to **`hotel_hub_demo`**, never to `MONGO_DB`, and starts with `dropDatabase()`. That makes it repeatable (second run = same counts, test-proven) and fixes the PROGRESS warning that ingesting a different seed into an existing database mixes data.
- The drop is guarded by `assertDemoDbName`: only `hotel_hub_demo` or `hotel_hub_demo_<suffix>` (tests use a suffix) is accepted; anything else throws before any connection work. Trade-off: you cannot point the demo at another name without editing the regex. That is intended (CLAUDE.md: no drops outside clearly named dev/test commands).
- The stages run in-process through the same exported functions the CLIs use (`ingestDirectory` was extracted from `ingest/cli.ts` so both share it). Alternative: spawn `npm run ...` child processes, which is closer to what a user types but loses typed results and is slower. The demo prints a stage/time table and the DQ status, and `dq` runs last.
- Defaults to seed 42 with all defects on, so the DQ board shows the expected warnings; `--defects none` shows the all-pass state. `--scale small` is accepted but its DQ result is not clean (D24).

## D26. Metabase is an opt-in compose profile (M8)

- `docker compose --profile metabase up -d`; a plain `docker compose up -d` starts only MongoDB. Trade-off: one more flag to remember, but the default quick start stays small and fast and Metabase's image is large.
- Metabase keeps its own settings in an H2 file on a named volume (`metabase_data`). Fine for a local demo; real use would need Postgres for Metabase's application database. Published on host port 3001 because 3000 is the REST API. It reaches MongoDB as `mongo:27017` inside the compose network.
- Image tag is `latest` for the demo (no pinned version), so a future Metabase release may change menus; the doc names the version it was checked against.

## D27. Canonical model: embed `nightly`, reference guests, integer cents, pre-aggregated metrics (recorded in M8)

These four SPEC 5.2 decisions were implemented in M3-M4 without their own entry; this is the write-up.

- **`nightly[]` is embedded in the reservation.** It is bounded (a stay is rarely over 30 nights), always read with the reservation, and M4 `$unwind`s it to get one row per stay night. Trade-off: a change to one night rewrites the whole document (acceptable: reservations are replaced wholesale by `bulkWrite`, D15), and a cross-reservation query by night needs `$unwind` instead of an index on a separate collection. Alternative: a `reservation_nights` collection, which would index per night but turn every reservation read into a join.
- **Guests are referenced by `guestId` only.** No name, email or other PII exists anywhere, also in the raw payloads (all data is simulated). Trade-off: no guest-level analysis beyond the id.
- **Money is integer minor units plus a currency code.** Floats cannot represent 0.1 exactly and sums drift; cents add exactly. The channel's decimal prices are converted once at the boundary (`toCents`, `Math.round(amount * 100)`), and `adr`/`revpar` are rounded to integer cents (D20). Trade-off: every consumer divides by 100 (Metabase, API clients); rounding happens exactly once per derived value.
- **Metrics are pre-aggregated into `daily_metrics` (and `pickup_snapshots`) instead of computed per API call.** Reads are a keyed lookup (about 5.5k rows for the whole history) instead of an aggregation over 87k stay nights, and Metabase can chart the collection directly. Trade-off: data can be stale until `npm run metrics` runs, late cancellations need a rebuild (hence the `maturing` null rule), and there is one more thing to keep correct. The rebuild is cheap (0.7 s) and idempotent, which is what makes this a good trade at this size.

## Where SPEC section 11's six required decisions live

| Topic                 | Decision                                                                     |
| --------------------- | ---------------------------------------------------------------------------- |
| Embed vs reference    | D27 (`nightly` embedded, guests by id)                                       |
| `$merge` vs on-demand | D27 (why pre-aggregate), D21, D22; D15 (why normalise does not use `$merge`) |
| Index field order     | D19, D20, D23                                                                |
| Cents vs floats       | D27, D20                                                                     |
| Raw/canonical split   | D10, D11, D15                                                                |
| Matching rules        | D17, D18                                                                     |
