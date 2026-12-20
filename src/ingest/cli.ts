import { createReadStream, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { loadConfig } from '../config.js';
import { connect } from '../db.js';
import { ensureIndexes } from '../db/indexes.js';
import { logger } from '../logger.js';
import { ingestReference, ingestSource, type SourceSummary } from './ingest.js';
import type { SourceName } from './schemas.js';

const Args = z.object({
  seed: z.coerce.number().int().nonnegative().default(42),
  in: z.string().optional(),
});

const FILES: Record<SourceName, string> = {
  pms: 'pms_reservations.ndjson',
  channel: 'channel_bookings.ndjson',
  rates: 'rates.ndjson',
};

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { seed: { type: 'string' }, in: { type: 'string' } } });
  const args = Args.parse(values);
  const dir = args.in ?? `data/seed-${args.seed}`;
  const cfg = loadConfig();
  const log = logger.child({ command: 'ingest', db: cfg.MONGO_DB, dir });

  const { db, close } = await connect();
  try {
    await ensureIndexes(db, { ingestTtlDays: cfg.INGEST_TTL_DAYS });
    const ref = await ingestReference(
      db,
      JSON.parse(readFileSync(join(dir, 'reference.json'), 'utf8')),
    );
    log.info(ref, 'reference data loaded');

    const summaries: SourceSummary[] = [];
    for (const source of ['pms', 'channel', 'rates'] as const) {
      const lines = createInterface({
        input: createReadStream(join(dir, FILES[source])),
        crlfDelay: Infinity,
      });
      const summary = await ingestSource(db, source, lines);
      log.info(summary, 'source ingested');
      summaries.push(summary);
    }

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
