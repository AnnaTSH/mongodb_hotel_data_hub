# mongodb_hotel_data_hub

A small backend that ingests hotel data from several differently-shaped sources into MongoDB, builds one trusted reservations model, computes revenue-management metrics, checks data quality, and serves everything through a REST API and Metabase-ready collections.

See [SPEC.md](SPEC.md) for the full specification. All data is simulated.

## Quick start (M0)

```bash
nvm use            # Node >=22, .nvmrc pins 24
npm install
cp .env.example .env
docker compose up -d
npm test
```

Other commands: `npm run lint`, `npm run typecheck`, `npm run format`.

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
