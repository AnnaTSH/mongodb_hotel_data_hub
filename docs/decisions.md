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
