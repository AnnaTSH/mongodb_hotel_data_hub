import { beforeAll, describe, expect, it } from 'vitest';
import type { Db } from 'mongodb';
import { CHECKS } from '../src/dq/checks.js';
import { runDq } from '../src/dq/run.js';
import type { CheckResult, DqContext } from '../src/dq/types.js';
import { ensureIndexes } from '../src/db/indexes.js';
import { DEFECT_KEYS, type DefectKey } from '../src/generator/defects.js';
import { DEFAULT_AS_OF, generate } from '../src/generator/index.js';
import { ingestReference, ingestSource } from '../src/ingest/ingest.js';
import { buildDailyMetrics } from '../src/metrics/dailyMetrics.js';
import { normalise } from '../src/normalise/normalise.js';
import { useTestDb } from './helpers.js';

const ASOF = new Date(`${DEFAULT_AS_OF}T00:00:00Z`);
const CTX: DqContext = { asOf: ASOF, tolerancePct: 0.5 };
const NAMES = Object.keys(CHECKS);

/** Generate, ingest, normalise and build metrics for one defect setting, in a throw-away database. */
async function load(db: Db, defects: ReadonlySet<DefectKey>, scale: 'small' | 'default' = 'small') {
  const gen = generate({ seed: 42, asOf: DEFAULT_AS_OF, scale, defects });
  const lines = (f: string): string[] => (gen.files[f] ?? '').split('\n');
  await ensureIndexes(db, { ingestTtlDays: 90 });
  await ingestReference(db, JSON.parse(gen.files['reference.json'] ?? '{}'));
  await ingestSource(db, 'pms', lines('pms_reservations.ndjson'));
  await ingestSource(db, 'channel', lines('channel_bookings.ndjson'));
  await ingestSource(db, 'rates', lines('rates.ndjson'));
  await normalise(db);
  await buildDailyMetrics(db, { asOf: ASOF });
  return gen;
}

const byCheck = (rs: CheckResult[]): Record<string, CheckResult> =>
  Object.fromEntries(rs.map((r) => [r.check, r]));

describe('dq: defects ON (acceptance: expected warnings, matching the answer key)', () => {
  const t = useTestDb();
  let gen: Awaited<ReturnType<typeof load>>;
  let res: Record<string, CheckResult>;
  let results: CheckResult[];

  beforeAll(async () => {
    gen = await load(t.db(), new Set(DEFECT_KEYS), 'default'); // the gap day lies outside the small window
    results = await runDq(t.db(), { asOf: ASOF });
    res = byCheck(results);
  });

  it('runs all 8 checks and stores them in the SPEC shape', async () => {
    expect(results.map((r) => r.check).sort()).toEqual([...NAMES].sort());
    const stored = await t.db().collection('dq_runs').find().toArray();
    expect(stored).toHaveLength(8);
    for (const d of stored) {
      expect(['pass', 'warn', 'fail']).toContain(d.status);
      expect(d.ranAt).toEqual(ASOF);
      expect(Array.isArray(d.sampleIds)).toBe(true);
      expect(d.observed).toBeTypeOf('object');
      expect(d.threshold).toBeTypeOf('object');
    }
  });

  it('is idempotent: a second run replaces the same documents', async () => {
    const before = await t.db().collection('dq_runs').find().sort({ _id: 1 }).toArray();
    await runDq(t.db(), { asOf: ASOF });
    const after = await t.db().collection('dq_runs').find().sort({ _id: 1 }).toArray();
    expect(after).toEqual(before);
  });

  it('freshness flags the generator gap day', () => {
    const gap = gen.manifest.defects.freshnessGap?.details as { source: string; gapDate: string };
    expect(res.freshness?.status).toBe('warn');
    expect(res.freshness?.sampleIds).toContain(`${gap.source}:${gap.gapDate}`);
  });

  it('completeness finds the injected orphans on both sides', () => {
    const o = res.completeness?.observed as { pmsMissingInChannel: number; channelOnly: number };
    const injectedChannelOnly = (gen.manifest.defects.orphans?.details as { channelOnly: string[] })
      .channelOnly.length;
    expect(res.completeness?.status).not.toBe('pass');
    expect(o.channelOnly).toBeGreaterThanOrEqual(injectedChannelOnly);
    expect(o.pmsMissingInChannel).toBeGreaterThan(0);
  });

  it('reconciliation reports outliers; all are injected beyond-tolerance ids', () => {
    const beyond = new Set(
      (gen.manifest.defects.priceMismatch?.details as { beyondTolerance: string[] })
        .beyondTolerance,
    );
    expect(res.reconciliation?.status).not.toBe('pass');
    expect(res.reconciliation?.sampleIds.length).toBeGreaterThan(0);
    for (const id of res.reconciliation?.sampleIds ?? []) expect(beyond.has(id)).toBe(true);
  });

  it('duplicates: raw duplicates warn, canonical stays clean', () => {
    const o = res.duplicates?.observed as { canonicalDuplicateKeys: number; rawDuplicates: number };
    expect(o.canonicalDuplicateKeys).toBe(0);
    expect(o.rawDuplicates).toBeGreaterThan(0);
    expect(res.duplicates?.status).toBe('warn');
  });

  it('schema drift names the new field, the renamed field and counts the rejects', () => {
    expect(res.schema_drift?.status).toBe('warn');
    expect(res.schema_drift?.sampleIds).toEqual(
      expect.arrayContaining(['pms:+loyaltyTier', 'pms:+categoryId', 'pms:-roomCategoryId']),
    );
    expect((res.schema_drift?.observed as { rejectedRecords: number }).rejectedRecords).toBe(
      gen.manifest.defects.badRecords?.count,
    );
  });

  it('referential integrity and metric sanity pass', () => {
    expect(res.referential_integrity?.status).toBe('pass');
    expect(res.metric_sanity?.status).toBe('pass');
  });
});

describe('dq: defects OFF (acceptance: everything passes)', () => {
  const t = useTestDb();
  let results: CheckResult[];
  beforeAll(async () => {
    await load(t.db(), new Set(), 'default'); // default scale: every source delivers every day
    results = await runDq(t.db(), { asOf: ASOF });
  });

  it('every check passes', () => {
    expect(results.filter((r) => r.status !== 'pass').map((r) => `${r.check}=${r.status}`)).toEqual(
      [],
    );
  });
});

describe('dq: failing cases built by hand', () => {
  const t = useTestDb();
  const day = (s: string): Date => new Date(`${s}T00:00:00Z`);

  it('freshness fails when a source is older than 24 h, and when a source is missing', async () => {
    const db = t.db();
    await db.collection('ingestion_batches').insertMany([
      { _id: 'pms:2026-12-17' as never, source: 'pms', batchDate: '2026-12-17' },
      { _id: 'channel:2026-12-20' as never, source: 'channel', batchDate: '2026-12-20' },
    ]);
    const out = await CHECKS.freshness!(db, CTX);
    expect(out.status).toBe('fail'); // pms is 3 days old, rates never delivered
    const obs = out.observed as Record<string, { ageHours?: number; lastBatch: string | null }>;
    expect(obs.pms?.ageHours).toBe(72);
    expect(obs.rates?.lastBatch).toBeNull();
  });

  it('completeness: a fully matched pair passes, a missing channel booking warns', async () => {
    const db = t.db();
    const base = { channel: 'booking_com', dq: { flags: [] as string[] } };
    await db.collection('reservations').insertMany([
      { _id: 'r1' as never, ...base, keys: { pms: 'r1', channelRef: 'BK-1' } },
      {
        _id: 'r2' as never,
        ...base,
        keys: { pms: 'r2' },
        dq: { flags: ['pms_missing_in_channel'] },
      },
    ]);
    await db.collection('raw_channel_bookings').insertMany([
      { sourceId: 'BK-1', payload: {}, _ingest: {} },
      { sourceId: 'BK-9', payload: {}, _ingest: {} }, // no reservation
    ]);
    const out = await CHECKS.completeness!(db, CTX);
    expect(out.observed).toMatchObject({ pmsMissingInChannel: 1, channelOnly: 1 });
    expect(out.status).toBe('fail'); // 1 of 2 is far above the 5% rate
    expect(out.sampleIds).toEqual(['r2', 'BK-9']);
  });

  it('reconciliation: within tolerance passes, beyond fails with count and amount', async () => {
    const db = t.db();
    const col = db.collection('reservations');
    const mk = (id: string, pct: number | null) => ({
      _id: id as never,
      keys: { pms: id, channelRef: `BK-${id}` },
      revenue: { roomNet: 10_000 },
      dq: { channelPriceDiffPct: pct, flags: [] },
    });
    await col.deleteMany({});
    await col.insertMany([mk('a', 0.2), mk('b', null)]);
    expect((await CHECKS.reconciliation!(db, CTX)).status).toBe('pass');
    await col.insertMany([mk('c', -4)]);
    const out = await CHECKS.reconciliation!(db, CTX);
    expect(out.observed).toMatchObject({
      matchedBookings: 2,
      outlierCount: 1,
      outlierAmountCents: 400,
    });
    expect(out.status).toBe('fail'); // 1 of 2
    expect(out.sampleIds).toEqual(['BK-c']);
  });

  it('duplicates: two reservations sharing a pms number fail', async () => {
    const db = t.db();
    const col = db.collection('reservations');
    await col.deleteMany({});
    await col.insertMany([
      { _id: 'a' as never, keys: { pms: 'a', pmsNumber: '1-1' } },
      { _id: 'b' as never, keys: { pms: 'b', pmsNumber: '2-2' } },
    ]);
    expect((await CHECKS.duplicates!(db, CTX)).status).toBe('pass');
    await col.insertOne({ _id: 'c' as never, keys: { pms: 'c', pmsNumber: '1-1' } });
    const out = await CHECKS.duplicates!(db, CTX);
    expect(out.status).toBe('fail');
    expect(out.sampleIds).toEqual(['1-1']);
  });

  it('referential integrity: unknown property and category fail', async () => {
    const db = t.db();
    await db.collection('properties').insertOne({ _id: 'p1' as never });
    await db
      .collection('room_categories')
      .insertOne({ _id: 'p1:cat_x' as never, propertyId: 'p1', key: 'x' });
    const col = db.collection('reservations');
    await col.deleteMany({});
    await col.insertOne({ _id: 'ok' as never, propertyId: 'p1', roomCategory: 'x' });
    expect((await CHECKS.referential_integrity!(db, CTX)).status).toBe('pass');
    await col.insertMany([
      { _id: 'badp' as never, propertyId: 'nope', roomCategory: 'x' },
      { _id: 'badc' as never, propertyId: 'p1', roomCategory: 'zzz' },
    ]);
    const out = await CHECKS.referential_integrity!(db, CTX);
    expect(out.status).toBe('fail');
    // 'badp' has a valid category key but its property is unknown, so it fails both lookups.
    expect(out.observed).toMatchObject({
      brokenReservations: 2,
      unknownProperty: 1,
      unknownRoomCategory: 2,
    });
  });

  it('volume anomaly: a steady series passes, a spike warns', async () => {
    const db = t.db();
    const col = db.collection('reservations');
    await col.deleteMany({});
    const docs = [];
    for (let d = 1; d <= 20; d++) {
      for (let i = 0; i < 20; i++) {
        docs.push({ _id: `v${d}-${i}` as never, bookedAt: new Date(Date.UTC(2026, 10, d, 12)) });
      }
    }
    await col.insertMany(docs);
    expect((await CHECKS.volume_anomaly!(db, CTX)).status).toBe('pass');
    await col.insertMany(
      Array.from({ length: 100 }, (_, i) => ({
        _id: `spike-${i}` as never,
        bookedAt: new Date(Date.UTC(2026, 10, 21, 12)),
      })),
    );
    const out = await CHECKS.volume_anomaly!(db, CTX);
    expect(out.status).toBe('warn');
    expect(out.sampleIds).toEqual(['2026-11-21']);
  });

  it('metric sanity: occupancy over 100% fails, implausible ADR warns, no rows fails', async () => {
    const db = t.db();
    const col = db.collection('daily_metrics');
    expect((await CHECKS.metric_sanity!(db, CTX)).status).toBe('fail'); // empty collection
    await col.insertMany([
      { _id: 'a' as never, occupancy: 0.8, adr: 15_000 },
      { _id: 'b' as never, occupancy: null, adr: null }, // maturing: not judged
    ]);
    expect((await CHECKS.metric_sanity!(db, CTX)).status).toBe('pass');
    await col.insertOne({ _id: 'c' as never, occupancy: 0.9, adr: 5 });
    expect((await CHECKS.metric_sanity!(db, CTX)).status).toBe('warn');
    await col.insertOne({ _id: 'd' as never, occupancy: 1.2, adr: 15_000 });
    const out = await CHECKS.metric_sanity!(db, CTX);
    expect(out.status).toBe('fail');
    expect(out.sampleIds).toEqual(['d']);
  });

  it('a check that throws is recorded as fail and does not stop the others', async () => {
    const original = CHECKS.freshness;
    CHECKS.freshness = () => Promise.reject(new Error('boom'));
    try {
      const rs = byCheck(await runDq(db0(), { asOf: day('2026-12-21') }));
      expect(rs.freshness?.status).toBe('fail');
      expect(rs.freshness?.observed).toEqual({ error: 'boom' });
      expect(Object.keys(rs)).toHaveLength(8);
    } finally {
      CHECKS.freshness = original!;
    }
  });

  const db0 = (): Db => t.db();
});
