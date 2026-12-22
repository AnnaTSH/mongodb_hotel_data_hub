import { parseArgs } from 'node:util';
import { loadConfig } from '../config.js';
import { connect } from '../db.js';
import { ensureIndexes } from '../db/indexes.js';
import { DEFAULT_AS_OF } from '../generator/index.js';
import { logger } from '../logger.js';
import { overallStatus } from '../api/routes/dq.js';
import { runDq } from './run.js';

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { 'as-of': { type: 'string' } } });
  const asOfStr = values['as-of'] ?? DEFAULT_AS_OF;
  const asOf = new Date(`${asOfStr}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfStr) || Number.isNaN(asOf.getTime()))
    throw new Error('Usage: npm run dq -- [--as-of YYYY-MM-DD]');

  const cfg = loadConfig();
  const log = logger.child({ command: 'dq', db: cfg.MONGO_DB });
  const { db, close } = await connect();
  try {
    await ensureIndexes(db, { ingestTtlDays: cfg.INGEST_TTL_DAYS });
    const t0 = Date.now();
    const results = await runDq(db, { asOf });
    const ms = Date.now() - t0;
    log.info({ ms, statuses: results.map((r) => `${r.check}=${r.status}`) }, 'dq finished');
    console.log(
      `\nData quality in ${cfg.MONGO_DB}, as of ${asOfStr} (${(ms / 1000).toFixed(1)} s)\n`,
    );
    for (const r of results) {
      console.log(
        `${r.status.toUpperCase().padEnd(5)} ${r.check.padEnd(22)} ${JSON.stringify(r.observed).slice(0, 110)}`,
      );
    }
    console.log(`\nOverall: ${overallStatus(results.map((r) => r.status))}\n`);
  } finally {
    await close();
  }
}

main().catch((err: unknown) => {
  logger.error({ err }, 'dq failed');
  process.exitCode = 1;
});
