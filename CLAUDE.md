# CLAUDE.md — Hotel Data Hub

## What this project is
A MongoDB + Node.js (TypeScript) data backend for a fictional hotel group. It ingests three simulated,
differently-shaped sources, builds one canonical `reservations` model, computes revenue metrics
(occupancy, ADR, RevPAR, pickup), runs data-quality checks, and serves a REST API.

**`SPEC.md` is the source of truth.** Read it before doing anything. If the spec and the code disagree,
tell me and ask which is right instead of silently choosing.

## Who I am and how I want to work
I am an experienced data engineer (Python, SQL, Databricks, Dagster, Airflow, dbt), new to MongoDB and Node.js.
This project is also my way of learning both properly, so:
- **Explain as you go**: briefly say what each aggregation stage or index does and why you chose it.
- **Plan first**: for any task bigger than a small edit, propose a short plan and wait for my OK.
- **One milestone at a time** (see SPEC.md section 10). Do not start the next one until I say so.
- **Learning checkpoints**: in M4 (metrics) and M5 (pickup), do NOT write the pipelines for me first.
  Give me the goal, the input and expected output shape, and a hint. I will write the first draft;
  you review it, run it, and suggest improvements.
- Keep answers short and concrete. Show diffs or file paths, not long re-explanations.

## Tech rules
- Node.js LTS, TypeScript `strict`, ES modules. No `any` without a comment explaining why.
- Use the official `mongodb` driver. **Do not use Mongoose.** Pipelines and indexes must be explicit and readable.
- Express 5 for the API, Zod for validation, Vitest for tests, pino for logs.
- Money is integer minor units + currency code. Never floats. Dates are UTC `Date` objects.
- Every pipeline and CLI command must be **idempotent**. Re-running it must not duplicate or change data.
- Do not add a dependency without telling me why it is needed.

## MongoDB rules
- Create all indexes in code, with a one-line comment on which query each index serves.
- For each hot query, run `explain("executionStats")` and save a short summary to `docs/explain/`.
- Prefer `$merge` for materialising results. Avoid `skip` pagination; use cursor/range pagination.
- Put long aggregation pipelines in their own named, typed functions with a comment per stage.
- Never drop or overwrite a collection outside of clearly named dev/test commands.

## Data rules
- All data is simulated. Never add real personal data, and never store PII (guests are ids only).
- The generator must be deterministic for a given `--seed`.
- Late-arriving data: use `null`, not `0`, for metrics that cannot be known yet.

## Definition of done for any task
1. `npm run lint`, `npm run typecheck` and `npm test` pass.
2. New behaviour has tests (idempotency and edge cases for pipelines).
3. Any new design decision is added to `docs/decisions.md` with the trade-off.
4. README or docs updated if commands or behaviour changed.
5. Small, focused commits with clear messages.

## Commands (keep this list up to date as you build)
- `docker compose up -d` — start MongoDB (and Metabase if enabled)
- `npm run generate -- --seed 42` — create simulated source data
- `npm run ingest` — load sources into raw collections
- `npm run normalise` — build canonical reservations
- `npm run explain` — save explain("executionStats") summaries to docs/explain/
- `npm run metrics` — build daily_metrics and pickup_snapshots
- `npm run dq` — run data-quality checks
- `npm run serve` — start the API
- `npm run demo` — run the whole pipeline on a fresh database
- `npm test`, `npm run lint`, `npm run typecheck`

## When you are unsure
Ask one clear question rather than guessing, especially about metric definitions, matching rules between
sources, and anything that changes the data model.
