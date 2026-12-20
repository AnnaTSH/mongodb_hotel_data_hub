import { loadConfig } from '../config.js';
import { connect } from '../db.js';
import { ensureIndexes } from '../db/indexes.js';
import { logger } from '../logger.js';
import { normalise } from './normalise.js';

async function main(): Promise<void> {
  const cfg = loadConfig();
  const log = logger.child({ command: 'normalise', db: cfg.MONGO_DB });
  const { db, close } = await connect();
  try {
    await ensureIndexes(db, { ingestTtlDays: cfg.INGEST_TTL_DAYS });
    const t0 = Date.now();
    const s = await normalise(db);
    log.info({ ...s, ms: Date.now() - t0 }, 'normalise finished');

    console.log(`\nNormalise in ${cfg.MONGO_DB} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    console.log(
      `Latest versions:  ${s.pmsLatest} PMS reservations, ${s.channelLatest} channel bookings`,
    );
    console.log(
      `Reservations:     ${s.written} written = ${s.inserted} inserted + ${s.modified} modified + ${s.unchanged} unchanged`,
    );
    console.log(
      `Matched:          ${s.matchedByNumber} by number, ${s.matchedByFallback} by fallback`,
    );
    console.log(
      `Channel unmatched: ${Object.entries(s.channelUnmatched)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')}`,
    );
    console.log(`Invalid raw docs: ${s.invalid}`);
    console.log('DQ flags on reservations:');
    for (const [flag, n] of Object.entries(s.flags).sort()) console.log(`  ${flag.padEnd(34)}${n}`);
    console.log('');
  } finally {
    await close();
  }
}

main().catch((err: unknown) => {
  logger.error({ err }, 'normalise failed');
  process.exitCode = 1;
});
