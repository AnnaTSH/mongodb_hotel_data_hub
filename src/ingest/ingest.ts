import type { AnyBulkWriteOperation, Db, Document } from 'mongodb';
import { Envelope, validate, type SourceName } from './schemas.js';
import { payloadHash, sha256 } from './hash.js';

export const RAW_COLLECTION: Record<SourceName, string> = {
  pms: 'raw_pms_reservations',
  channel: 'raw_channel_bookings',
  rates: 'raw_rates',
};

export interface Counts {
  received: number;
  inserted: number;
  duplicates: number;
  rejected: number;
}

export interface SourceSummary extends Counts {
  source: SourceName;
  batches: number;
}

const CHUNK = 1000;

/** One input line: either a parsed payload, or a line that could not even be parsed. */
type Item =
  | { kind: 'payload'; payload: Record<string, unknown> }
  | { kind: 'broken'; raw: string; reason: string };

/**
 * Ingest one source. `lines` are NDJSON `{batchDate, payload}` lines, sorted by batchDate.
 * Idempotent: a payload already stored (same source + sourceId + payloadHash) is never touched again.
 */
export async function ingestSource(
  db: Db,
  source: SourceName,
  lines: AsyncIterable<string> | Iterable<string>,
  now: Date = new Date(),
): Promise<SourceSummary> {
  const summary: SourceSummary = {
    source,
    batches: 0,
    received: 0,
    inserted: 0,
    duplicates: 0,
    rejected: 0,
  };
  let batchDate: string | null = null;
  let items: Item[] = [];

  const flush = async (): Promise<void> => {
    if (batchDate === null || items.length === 0) return;
    const counts = await ingestBatch(db, source, batchDate, items, now);
    summary.batches++;
    summary.received += counts.received;
    summary.inserted += counts.inserted;
    summary.duplicates += counts.duplicates;
    summary.rejected += counts.rejected;
    items = [];
  };

  for await (const line of lines) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // A line we cannot parse has no batchDate; attach it to the batch being read.
      batchDate ??= 'unknown';
      items.push({ kind: 'broken', raw: line, reason: 'invalid_json' });
      continue;
    }
    const env = Envelope.safeParse(parsed);
    if (!env.success) {
      batchDate ??= 'unknown';
      items.push({ kind: 'broken', raw: line, reason: 'invalid_envelope' });
      continue;
    }
    if (batchDate !== null && env.data.batchDate !== batchDate) await flush();
    batchDate = env.data.batchDate;
    items.push({ kind: 'payload', payload: env.data.payload });
  }
  await flush();
  return summary;
}

async function ingestBatch(
  db: Db,
  source: SourceName,
  batchDate: string,
  items: Item[],
  now: Date,
): Promise<Counts> {
  const batchId = `${source}:${batchDate}`;
  const rawOps: AnyBulkWriteOperation<Document>[] = [];
  const rejectOps: AnyBulkWriteOperation<Document>[] = [];

  for (const item of items) {
    if (item.kind === 'broken') {
      rejectOps.push(
        rejectOp(source, batchId, sha256(item.raw), item.reason, { rawLine: item.raw }, now),
      );
      continue;
    }
    const hash = payloadHash(item.payload);
    const check = validate(source, item.payload);
    if (!check.ok) {
      rejectOps.push(rejectOp(source, batchId, hash, check.reason, { payload: item.payload }, now));
      continue;
    }
    // Upsert keyed on (source, sourceId, payloadHash): matches an existing doc -> no change
    // (counted as duplicate); otherwise inserts. $setOnInsert means existing docs are never rewritten.
    rawOps.push({
      updateOne: {
        filter: { '_ingest.source': source, sourceId: check.sourceId, '_ingest.payloadHash': hash },
        update: {
          $setOnInsert: {
            payload: item.payload,
            '_ingest.batchId': batchId,
            '_ingest.batchDate': batchDate,
            '_ingest.ingestedAt': now,
          },
        },
        upsert: true,
      },
    });
  }

  let inserted = 0;
  let duplicates = 0;
  const raw = db.collection(RAW_COLLECTION[source]);
  for (let i = 0; i < rawOps.length; i += CHUNK) {
    // ordered:false: one failing op does not stop the rest of the chunk.
    const res = await raw.bulkWrite(rawOps.slice(i, i + CHUNK), { ordered: false });
    inserted += res.upsertedCount;
    duplicates += res.matchedCount;
  }
  const rejects = db.collection('raw_rejects');
  for (let i = 0; i < rejectOps.length; i += CHUNK) {
    await rejects.bulkWrite(rejectOps.slice(i, i + CHUNK), { ordered: false });
  }

  const counts: Counts = {
    received: items.length,
    inserted,
    duplicates,
    rejected: rejectOps.length,
  };

  // Immutable batch record: written once, on the first load of this (source, batchDate).
  await db
    .collection('ingestion_batches')
    .updateOne(
      { _id: batchId as unknown as Document['_id'] },
      { $setOnInsert: { source, batchDate, ...counts, firstIngestedAt: now } },
      { upsert: true },
    );
  return counts;
}

function rejectOp(
  source: SourceName,
  batchId: string,
  hash: string,
  reason: string,
  body: Document,
  now: Date,
): AnyBulkWriteOperation<Document> {
  return {
    updateOne: {
      filter: { source, batchId, payloadHash: hash },
      update: { $setOnInsert: { reason, ...body, rejectedAt: now } },
      upsert: true,
    },
  };
}

interface ReferenceFile {
  properties: Document[];
  roomCategories: Document[];
}

/** Load reference data. replaceOne with identical content is a no-op, so this is idempotent. */
export async function ingestReference(
  db: Db,
  ref: ReferenceFile,
): Promise<{ properties: number; roomCategories: number }> {
  const upsertAll = async (collection: string, docs: Document[]): Promise<void> => {
    if (docs.length === 0) return;
    await db
      .collection(collection)
      .bulkWrite(
        docs.map((d) => ({ replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } })),
      );
  };
  await upsertAll('properties', ref.properties);
  await upsertAll('room_categories', ref.roomCategories);
  return { properties: ref.properties.length, roomCategories: ref.roomCategories.length };
}
