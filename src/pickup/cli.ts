import { parseArgs } from 'node:util';
import { loadConfig } from '../config.js';
import { connect } from '../db.js';
import { ensureIndexes } from '../db/indexes.js';
import { DEFAULT_AS_OF } from '../generator/index.js';
import { logger } from '../logger.js';
import { buildPickupSnapshots } from './snapshots.js';
import { DEFAULT_HORIZON_DAYS } from './types.js';

const DAY_MS = 86_400_000;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' }, // first snapshot day, default asOf - 29 days (30 snapshots)
      to: { type: 'string' }, // last snapshot day, default asOf
      horizon: { type: 'string' },
    },
  });
  const to = new Date(`${values.to ?? DEFAULT_AS_OF}T00:00:00Z`);
  const from = values.from
    ? new Date(`${values.from}T00:00:00Z`)
    : new Date(to.getTime() - 29 * DAY_MS);
  const horizonDays = values.horizon ? Number(values.horizon) : DEFAULT_HORIZON_DAYS;
  if (
    !Number.isInteger(horizonDays) ||
    horizonDays < 1 ||
    Number.isNaN(from.getTime()) ||
    from > to
  ) {
    throw new Error(
      'Usage: npm run pickup -- [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--horizon DAYS]',
    );
  }

  const cfg = loadConfig();
  const log = logger.child({ command: 'pickup', db: cfg.MONGO_DB });
  const { db, close } = await connect();
  try {
    await ensureIndexes(db, { ingestTtlDays: cfg.INGEST_TTL_DAYS });
    const t0 = Date.now();
    const s = await buildPickupSnapshots(db, { from, to, horizonDays });
    const ms = Date.now() - t0;
    log.info({ ...s, ms, horizonDays }, 'pickup finished');
    console.log(`\nPickup in ${cfg.MONGO_DB} (${(ms / 1000).toFixed(1)} s)`);
    console.log(
      `pickup_snapshots: ${s.written} documents merged for ${s.snapshots} snapshot days\n`,
    );
  } finally {
    await close();
  }
}

main().catch((err: unknown) => {
  logger.error({ err }, 'pickup failed');
  process.exitCode = 1;
});
