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
