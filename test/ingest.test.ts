import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Db } from 'mongodb';
import { ensureIndexes } from '../src/db/indexes.js';
import { DEFECT_KEYS } from '../src/generator/defects.js';
import { DEFAULT_AS_OF, generate, type GenerateResult } from '../src/generator/index.js';
import {
  RAW_COLLECTION,
  ingestReference,
  ingestSource,
  type SourceSummary,
} from '../src/ingest/ingest.js';
import { payloadHash, stableStringify } from '../src/ingest/hash.js';
import { validate, type SourceName } from '../src/ingest/schemas.js';
import { useTestDb } from './helpers.js';

const SOURCES = ['pms', 'channel', 'rates'] as const;
const FILE: Record<SourceName, string> = {
  pms: 'pms_reservations.ndjson',
  channel: 'channel_bookings.ndjson',
  rates: 'rates.ndjson',
};
const linesOf = (gen: GenerateResult, s: SourceName): string[] =>
  (gen.files[FILE[s]] ?? '').split('\n');

async function runAll(db: Db, gen: GenerateResult): Promise<Record<SourceName, SourceSummary>> {
  const ref = JSON.parse(gen.files['reference.json'] ?? '{}');
  await ingestReference(db, ref);
  const out = {} as Record<SourceName, SourceSummary>;
  for (const s of SOURCES) out[s] = await ingestSource(db, s, linesOf(gen, s));
  return out;
}

/** Order-independent fingerprint of a collection, to prove a re-run changed nothing. */
async function fingerprint(db: Db, collection: string): Promise<string> {
  const docs = await db.collection(collection).find({}).sort({ _id: 1 }).toArray();
  return createHash('sha256').update(JSON.stringify(docs)).digest('hex');
}

describe('hashing and validation', () => {
  it('hash ignores key order but not content', () => {
    expect(payloadHash({ a: 1, b: { c: 2, d: 3 } })).toBe(payloadHash({ b: { d: 3, c: 2 }, a: 1 }));
    expect(payloadHash({ a: 1 })).not.toBe(payloadHash({ a: 2 }));
    expect(stableStringify({ b: [2, { y: 1, x: 2 }], a: null })).toBe(
      '{"a":null,"b":[2,{"x":2,"y":1}]}',
    );
  });

  it('tolerates drift and a missing pmsConfirmationNumber, rejects broken records', () => {
    const pms = {
      id: 'r1',
      propertyId: 'p',
      state: 'Confirmed',
      createdUtc: '2026-01-01T00:00:00Z',
      updatedUtc: '2026-01-01T00:00:00Z',
      startUtc: '2026-02-01T00:00:00Z',
      endUtc: '2026-02-02T00:00:00Z',
      adults: 2,
      items: [{ type: 'NightRevenue', date: '2026-02-01', net: 100, tax: 10, currency: 'EUR' }],
    };
    expect(validate('pms', { ...pms, roomCategoryId: 'cat_x' }).ok).toBe(true);
    expect(validate('pms', { ...pms, categoryId: 'cat_x', loyaltyTier: 'gold' }).ok).toBe(true); // drifted shape
    expect(validate('pms', { ...pms, roomCategoryId: 'cat_x', adults: 'two' }).ok).toBe(false);
    expect(validate('pms', { ...pms }).ok).toBe(false); // no category at all
    const ch = {
      bookingRef: 'BK-1',
      status: 'booked',
      checkIn: '2026-02-01',
      checkOut: '2026-02-02',
      totalPrice: { amount: 1, currency: 'EUR' },
    };
    expect(validate('channel', ch).ok).toBe(true); // no pmsConfirmationNumber is fine
    expect(validate('channel', { ...ch, totalPrice: null }).ok).toBe(false);
  });
});

describe('ingest (real MongoDB)', () => {
  const t = useTestDb();
  const gen = generate({
    seed: 42,
    asOf: DEFAULT_AS_OF,
    scale: 'small',
    defects: new Set(DEFECT_KEYS),
  });
  let first: Record<SourceName, SourceSummary>;
  let second: Record<SourceName, SourceSummary>;
  const prints: Record<string, string> = {};
  const collections = [
    ...Object.values(RAW_COLLECTION),
    'raw_rejects',
    'ingestion_batches',
    'properties',
    'room_categories',
  ];

  beforeAll(async () => {
    await ensureIndexes(t.db(), { ingestTtlDays: 90 });
    first = await runAll(t.db(), gen);
    for (const c of collections) prints[c] = await fingerprint(t.db(), c);
    second = await runAll(t.db(), gen);
  });

  it('first run inserts data', () => {
    for (const s of SOURCES) expect(first[s].inserted).toBeGreaterThan(0);
  });

  it('second run inserts nothing (idempotent)', () => {
    for (const s of SOURCES) {
      expect(second[s].inserted).toBe(0);
      expect(second[s].duplicates).toBe(first[s].inserted + first[s].duplicates);
      expect(second[s].rejected).toBe(first[s].rejected);
    }
  });

  it('second run changes no document in any collection', async () => {
    for (const c of collections) expect(await fingerprint(t.db(), c)).toBe(prints[c]);
  });

  it('every batch balances: received = inserted + duplicates + rejected', async () => {
    const batches = await t.db().collection('ingestion_batches').find({}).toArray();
    expect(batches.length).toBeGreaterThan(0);
    for (const b of batches) expect(b.received).toBe(b.inserted + b.duplicates + b.rejected);
  });

  it('batch totals match the collections', async () => {
    for (const s of SOURCES) {
      const batches = await t.db().collection('ingestion_batches').find({ source: s }).toArray();
      const inserted = batches.reduce((sum, b) => sum + (b.inserted as number), 0);
      expect(await t.db().collection(RAW_COLLECTION[s]).countDocuments()).toBe(inserted);
    }
  });

  it('stores the injected bad copies in raw_rejects, never in raw', async () => {
    const injected = gen.manifest.defects.badRecords?.count ?? 0;
    expect(injected).toBeGreaterThan(0);
    const rejected = await t.db().collection('raw_rejects').countDocuments();
    expect(rejected).toBeGreaterThan(0);
    expect(rejected).toBeLessThanOrEqual(injected);
    const sample = await t.db().collection('raw_rejects').findOne({});
    expect(sample?.reason).toEqual(expect.any(String));
    expect(
      await t
        .db()
        .collection('raw_pms_reservations')
        .countDocuments({ sourceId: { $in: [null, undefined] } }),
    ).toBe(0);
  });

  it('counts duplicate deliveries instead of storing them', async () => {
    const dups = SOURCES.reduce((n, s) => n + first[s].duplicates, 0);
    expect(dups).toBeGreaterThan(0);
  });

  it('keeps out-of-order versions as separate raw documents with metadata', async () => {
    const id = gen.manifest.defects.outOfOrder?.ids[0];
    const docs = await t.db().collection('raw_pms_reservations').find({ sourceId: id }).toArray();
    expect(docs.length).toBeGreaterThanOrEqual(2);
    for (const d of docs) {
      expect(d._ingest).toMatchObject({ source: 'pms', batchId: expect.stringMatching(/^pms:/) });
      expect(d._ingest.payloadHash).toHaveLength(64);
    }
  });

  it('accepts drifted PMS payloads', async () => {
    const n = await t
      .db()
      .collection('raw_pms_reservations')
      .countDocuments({ 'payload.categoryId': { $exists: true } });
    expect(n).toBeGreaterThan(0);
  });

  it('loads reference data', async () => {
    expect(await t.db().collection('properties').countDocuments()).toBe(3);
    expect(await t.db().collection('room_categories').countDocuments()).toBe(12);
  });

  it('has the indexes, and the unique index blocks a manual duplicate', async () => {
    const idx = await t.db().collection('raw_pms_reservations').indexes();
    expect(idx.map((i) => i.name)).toEqual(
      expect.arrayContaining(['uniq_source_id_hash', 'ttl_ingested_at']),
    );
    const doc = await t.db().collection('raw_pms_reservations').findOne({});
    expect(doc).not.toBeNull();
    const { _id, ...rest } = doc ?? {};
    void _id;
    await expect(t.db().collection('raw_pms_reservations').insertOne(rest)).rejects.toThrow(
      /E11000/,
    );
  });

  it('survives garbage lines without crashing the batch', async () => {
    const db = t.db();
    const good = linesOf(gen, 'rates').find((l) => l.trim() !== '') ?? '';
    const date = (JSON.parse(good) as { batchDate: string }).batchDate;
    const summary = await ingestSource(db, 'rates', [
      'not json at all',
      '{"batchDate":"x"}',
      good,
      `{"batchDate":"${date}","payload":{"date":"bad"}}`,
    ]);
    expect(summary.rejected).toBe(3);
    expect(summary.received).toBe(4);
    const again = await ingestSource(db, 'rates', ['not json at all']);
    expect(again.rejected).toBe(1);
    const n = await db.collection('raw_rejects').countDocuments({ rawLine: 'not json at all' });
    expect(n).toBe(1); // re-running does not duplicate rejects
  });
});
