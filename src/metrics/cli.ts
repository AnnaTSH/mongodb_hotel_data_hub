import { loadConfig } from '../config.js';
import { connect } from '../db.js';
import { ensureIndexes } from '../db/indexes.js';
import { DEFAULT_AS_OF } from '../generator/index.js';
import { logger } from '../logger.js';
import { buildDailyMetrics } from './dailyMetrics.js';

async function main(): Promise<void> {
  const cfg = loadConfig();
  const log = logger.child({ command: 'metrics', db: cfg.MONGO_DB });
  const { db, close } = await connect();
  try {
    await ensureIndexes(db, { ingestTtlDays: cfg.INGEST_TTL_DAYS });
    const t0 = Date.now();
    const s = await buildDailyMetrics(db, { asOf: new Date(`${DEFAULT_AS_OF}T00:00:00Z`) });
    const ms = Date.now() - t0;
    log.info({ ...s, ms }, 'metrics finished');
    console.log(`\nMetrics in ${cfg.MONGO_DB} (${(ms / 1000).toFixed(1)} s)`);
    console.log(`daily_metrics: ${s.written} documents merged, ${s.removed} stale removed\n`);
  } finally {
    await close();
  }
}

main().catch((err: unknown) => {
  logger.error({ err }, 'metrics failed');
  process.exitCode = 1;
});
