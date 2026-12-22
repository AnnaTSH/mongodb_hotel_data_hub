import { createReadStream, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Db } from 'mongodb';
import { ingestReference, ingestSource, type SourceSummary } from './ingest.js';
import type { SourceName } from './schemas.js';

/** File name of each source inside a generator output directory. */
const FILES: Record<SourceName, string> = {
  pms: 'pms_reservations.ndjson',
  channel: 'channel_bookings.ndjson',
  rates: 'rates.ndjson',
};

export interface DirectoryIngest {
  reference: { properties: number; roomCategories: number };
  sources: SourceSummary[];
}

/** Load reference data, then each source file of a generator output directory (shared by `ingest` and `demo`). */
export async function ingestDirectory(db: Db, dir: string): Promise<DirectoryIngest> {
  const reference = await ingestReference(
    db,
    JSON.parse(readFileSync(join(dir, 'reference.json'), 'utf8')),
  );
  const sources: SourceSummary[] = [];
  for (const source of ['pms', 'channel', 'rates'] as const) {
    const lines = createInterface({
      input: createReadStream(join(dir, FILES[source])),
      crlfDelay: Infinity,
    });
    sources.push(await ingestSource(db, source, lines));
  }
  return { reference, sources };
}
