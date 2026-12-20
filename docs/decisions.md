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
- **Decision:** `buildWorld` creates clean reservations (with a capacity ledger so rooms are never oversold). PMS, channel and rates payloads are derived from it; defects are injected into the *deliveries*, never the truth. `defects.json` lists every injected id.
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

## D9. Bad records are *extra* corrupted copies
- **Decision:** missing fields / wrong types are injected as additional deliveries next to the clean original, not by corrupting the only copy.
- **Trade-off:** realistic enough ("a faulty re-send") and ingest rejects can be tested without destroying truth, so canonical data stays recoverable with defects ON. A truly lost record is modelled separately by the orphan defects.

## D10. Raw document shape and payload hash
- **Decision:** raw docs are `{sourceId, payload, _ingest:{source, batchId, batchDate, ingestedAt, payloadHash}}`. `payload` is stored exactly as received. `payloadHash` is sha256 of the payload with keys sorted recursively.
- **Trade-off:** one extra nesting level (`payload.x` in queries) in exchange for never mixing source fields with our metadata. Hashing sorted JSON means a source that merely reorders keys is not treated as a new version.

## D11. Idempotent ingest = upsert with `$setOnInsert`, and immutable batch records
- **Decision:** each record is an `updateOne` upsert filtered on (`source`, `sourceId`, `payloadHash`) with only `$setOnInsert`. `upsertedCount` = inserted, `matchedCount` = duplicates. `ingestion_batches` has one doc per (source, batchDate), `_id = "<source>:<batchDate>"`, written with `$setOnInsert` too.
- **Trade-off:** a re-run changes nothing, not even `ingestedAt`, so "first delivery wins" and the DB stays byte-identical. The cost is that a re-run is visible only in the command output, not as a new DB document; batch counts describe the first load of that batch. A redelivered identical payload is counted as a duplicate in the *later* batch but not stored twice. If a crash interrupts a batch, the re-run inserts the rest but the batch doc keeps the counts from its first (interrupted) write; acceptable for a simulated pipeline.

## D12. Rejects go to their own collection `raw_rejects`
- **Decision:** records failing the minimal check (or unparseable lines) are upserted into `raw_rejects` with `reason`, the payload (or raw line), and `batchId`. Unique on (`source`, `batchId`, `payloadHash`), with the same TTL as raw.
- **Trade-off:** a separate collection (rather than an array on the batch doc) keeps batch docs small and rejects queryable and indexable, and avoids the 16 MB document limit if a source goes wrong.

## D13. Validation at ingest is deliberately minimal and tolerant
- **Decision:** reject only what is structurally unusable (missing key/id, wrong types, bad dates, unknown PMS state). Unknown extra fields, the renamed `categoryId`, new `loyaltyTier` and a missing `pmsConfirmationNumber` are accepted.
- **Trade-off:** schema drift and missing links are data-quality findings (M7), not ingest failures, so raw keeps everything we can still interpret. The risk is that a *new* kind of bad data passes ingest and surfaces later, which is the job of the DQ checks.

## D14. Compose publishes MongoDB on host port 27018
- **Decision:** `27018:27017`, and `MONGO_URI` defaults to `localhost:27018`.
- **Why:** a native `mongod` was already listening on `localhost:27017` on the dev machine, so the driver silently connected to that instead of the container. A non-default port removes the ambiguity for anyone with a local MongoDB.
