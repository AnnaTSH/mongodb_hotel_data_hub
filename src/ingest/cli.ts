import { parseArgs } from 'node:util';
import { z } from 'zod';
import { loadConfig } from '../config.js';
import { connect } from '../db.js';
import { ensureIndexes } from '../db/indexes.js';
import { logger } from '../logger.js';
import { ingestDirectory } from './directory.js';

const Args = z.object({
  seed: z.coerce.number().int().nonnegative().default(42),
  in: z.string().optional(),
});

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { seed: { type: 'string' }, in: { type: 'string' } } });
  const args = Args.parse(values);
  const dir = args.in ?? `data/seed-${args.seed}`;
  const cfg = loadConfig();
  const log = logger.child({ command: 'ingest', db: cfg.MONGO_DB, dir });

  const { db, close } = await connect();
  try {
    await ensureIndexes(db, { ingestTtlDays: cfg.INGEST_TTL_DAYS });
    const { reference: ref, sources: summaries } = await ingestDirectory(db, dir);
    log.info(ref, 'reference data loaded');
    for (const s of summaries) log.info(s, 'source ingested');

    console.log(`\nIngest into ${cfg.MONGO_DB} from ${dir}`);
    console.log(
      `Reference: ${ref.properties} properties, ${ref.roomCategories} room categories (upserted)\n`,
    );
    console.log('source    batches  received  inserted  duplicates  rejected');
    for (const s of summaries) {
      console.log(
        `${s.source.padEnd(8)}${String(s.batches).padStart(9)}${String(s.received).padStart(10)}` +
          `${String(s.inserted).padStart(10)}${String(s.duplicates).padStart(12)}${String(s.rejected).padStart(10)}`,
      );
    }
    console.log('');
  } finally {
    await close();
  }
}

main().catch((err: unknown) => {
  logger.error({ err }, 'ingest failed');
  process.exitCode = 1;
});
