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
