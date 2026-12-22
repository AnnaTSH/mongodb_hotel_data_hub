import { mkdirSync, writeFileSync } from 'node:fs';
import type { Db, Document } from 'mongodb';
import { loadConfig } from '../config.js';
import { connect } from '../db.js';
import { ensureIndexes } from './indexes.js';
import { breakdownsPipeline, channelMixPipeline } from '../metrics/breakdowns.js';
import { dailyMetricsPipeline } from '../metrics/dailyMetrics.js';
import { pickupPipeline } from '../pickup/pickup.js';
import { pickupSnapshotPipeline } from '../pickup/snapshots.js';
import { channelOnlyPipeline, volumePipeline } from '../dq/checks.js';
import { latestChannelPipeline, latestPmsPipeline } from '../normalise/normalise.js';

// Dev tool: runs explain("executionStats") for each hot query and saves a short summary
// to docs/explain/. Re-run after changing indexes or queries. Read-only.

interface Stats {
  nReturned: number;
  totalKeysExamined: number;
  totalDocsExamined: number;
  executionTimeMillis: number;
  index: string;
}

/** Find the first executionStats block anywhere in an explain result (shape differs by stage/engine). */
function findStats(node: unknown): Document | null {
  if (node === null || typeof node !== 'object') return null;
  const o = node as Document;
  if (typeof o.totalKeysExamined === 'number' && typeof o.totalDocsExamined === 'number') return o;
  for (const v of Object.values(o)) {
    const hit = findStats(v);
    if (hit) return hit;
  }
  return null;
}

/** Names of the indexes used by the winning plan (IXSCAN stages), or "COLLSCAN". */
function planIndexes(node: unknown, found: Set<string> = new Set()): string {
  if (node !== null && typeof node === 'object') {
    const o = node as Document;
    if (o.stage === 'COLLSCAN') found.add('COLLSCAN');
    if (typeof o.indexName === 'string') found.add(o.indexName);
    for (const v of Object.values(o)) planIndexes(v, found);
  }
  return [...found].join(', ') || 'none';
}

/** The winning plan only (rejected plans would also mention indexes that were NOT used). */
function winningPlanOf(explain: Document): unknown {
  const top = explain.queryPlanner?.winningPlan;
  if (top) return top;
  // Aggregations: the plan sits inside the first $cursor stage.
  return explain.stages?.[0]?.$cursor?.queryPlanner?.winningPlan ?? explain.stages ?? explain;
}

function summarise(explain: Document): Stats {
  const s = findStats(explain) ?? {};
  return {
    nReturned: Number(s.nReturned ?? 0),
    totalKeysExamined: Number(s.totalKeysExamined ?? 0),
    totalDocsExamined: Number(s.totalDocsExamined ?? 0),
    executionTimeMillis: Number(s.executionTimeMillis ?? 0),
    index: planIndexes(winningPlanOf(explain)),
  };
}

interface Query {
  name: string;
  serves: string;
  run: (db: Db) => Promise<Document>;
}

const find = (collection: string, filter: Document, sort?: Document): Query['run'] => {
  return (db) => {
    let c = db.collection(collection).find(filter);
    if (sort) c = c.sort(sort);
    return c.explain('executionStats');
  };
};

const QUERIES: Query[] = [
  {
    name: 'normalise: latest PMS version per reservation',
    serves: 'raw_pms_reservations.idx_latest_version',
    run: (db) =>
      db
        .collection('raw_pms_reservations')
        .aggregate(latestPmsPipeline(), { allowDiskUse: true })
        .explain('executionStats'),
  },
  {
    name: 'normalise: latest channel version per booking',
    serves: 'none (sort key is computed with $dateFromString, so it cannot use an index)',
    run: (db) =>
      db
        .collection('raw_channel_bookings')
        .aggregate(latestChannelPipeline(), { allowDiskUse: true })
        .explain('executionStats'),
  },
  {
    name: 'reservations of one property, check-in in a month, sorted by check-in',
    serves: 'reservations.idx_property_checkin_status',
    run: find(
      'reservations',
      {
        propertyId: 'prop_bcn_01',
        checkIn: { $gte: new Date('2026-05-01T00:00:00Z'), $lt: new Date('2026-06-01T00:00:00Z') },
      },
      { checkIn: 1 },
    ),
  },
  {
    name: 'same, only confirmed',
    serves: 'reservations.idx_sold_by_checkin (partial index, query status implies its filter)',
    run: find(
      'reservations',
      {
        propertyId: 'prop_bcn_01',
        status: 'confirmed',
        checkIn: { $gte: new Date('2027-02-01T00:00:00Z'), $lt: new Date('2027-03-01T00:00:00Z') },
      },
      { checkIn: 1 },
    ),
  },
  {
    name: 'one reservation by channel booking reference',
    serves: 'reservations.uniq_channel_ref',
    run: find('reservations', { 'keys.channelRef': 'BK-90000044' }),
  },
];

const MONTH = { from: new Date('2026-05-01T00:00:00Z'), to: new Date('2026-06-01T00:00:00Z') };

const METRIC_QUERIES: Query[] = [
  {
    name: 'metrics: build daily_metrics (match + unwind + group over sold stays)',
    serves: 'reservations.idx_sold_by_checkin (partial index on sold statuses)',
    run: (db) =>
      db
        .collection('reservations')
        .aggregate(dailyMetricsPipeline(new Date('2026-12-20T00:00:00Z')), { allowDiskUse: true })
        .explain('executionStats'),
  },
  {
    name: 'metrics: lead-time / stay-length / cancellation $facet, one property, one month',
    serves: 'reservations.idx_property_checkin_status',
    run: (db) =>
      db
        .collection('reservations')
        .aggregate(breakdownsPipeline({ propertyId: 'prop_bcn_01', ...MONTH }))
        .explain('executionStats'),
  },
  {
    name: 'metrics: daily series of one property, one month, all channels row',
    serves: 'daily_metrics.uniq_property_date_channel',
    run: find(
      'daily_metrics',
      {
        propertyId: 'prop_bcn_01',
        channel: 'all',
        stayDate: { $gte: MONTH.from, $lt: MONTH.to },
      },
      { stayDate: 1 },
    ),
  },
  {
    name: 'metrics: channel mix of one property, one month',
    serves: 'daily_metrics.uniq_property_date_channel',
    run: (db) =>
      db
        .collection('daily_metrics')
        .aggregate(channelMixPipeline({ propertyId: 'prop_bcn_01', ...MONTH }))
        .explain('executionStats'),
  },
];

const SNAP = new Date('2026-12-20T00:00:00Z');
const PICKUP_QUERIES: Query[] = [
  {
    name: 'pickup: build one snapshot day (match + unwind + group + $densify), 90-day horizon',
    serves:
      'reservations (no index starts with bookedAt/checkIn alone, see docs/explain/m5-pickup.md)',
    run: (db) =>
      db
        .collection('reservations')
        .aggregate(pickupSnapshotPipeline(SNAP, 90), { allowDiskUse: true })
        .explain('executionStats'),
  },
  {
    name: 'pickup: pickup(7) of one property, 30 stay dates',
    serves: 'pickup_snapshots.uniq_property_stay_snapshot',
    run: (db) =>
      db
        .collection('pickup_snapshots')
        .aggregate(
          pickupPipeline({
            propertyId: 'prop_bcn_01',
            from: new Date('2027-01-01T00:00:00Z'),
            to: new Date('2027-01-30T00:00:00Z'),
            snapshotDate: SNAP,
            days: 7,
          }),
        )
        .explain('executionStats'),
  },
  {
    name: 'pickup: pace of one stay date across snapshots',
    serves: 'pickup_snapshots.uniq_property_stay_snapshot',
    run: find(
      'pickup_snapshots',
      { propertyId: 'prop_bcn_01', stayDate: new Date('2027-01-10T00:00:00Z') },
      { snapshotDate: 1 },
    ),
  },
];

const API_QUERIES: Query[] = [
  {
    name: 'api: /reservations page 1 (one property, sort checkIn,_id, limit 51)',
    serves: 'reservations.idx_property_checkin_id',
    run: (db) =>
      db
        .collection('reservations')
        .find({ propertyId: 'prop_bcn_01' })
        .sort({ checkIn: 1, _id: 1 })
        .limit(51)
        .explain('executionStats'),
  },
  {
    name: 'api: /reservations deep page (keyset cursor, status=processed)',
    serves: 'reservations.idx_property_checkin_id (status filtered on the document)',
    run: (db) =>
      db
        .collection<{ _id: string }>('reservations') // string ids, not ObjectIds
        .find({
          $and: [
            { propertyId: 'prop_bcn_01' },
            { status: 'processed' },
            { checkIn: { $gte: new Date('2026-09-01T00:00:00Z') } },
            { $nor: [{ checkIn: new Date('2026-09-01T00:00:00Z'), _id: { $lte: 'res_020000' } }] },
          ],
        })
        .sort({ checkIn: 1, _id: 1 })
        .limit(51)
        .explain('executionStats'),
  },
  {
    name: 'api: /dq/status (newest run per check)',
    serves: 'dq_runs.idx_check_ranat',
    run: (db) =>
      db
        .collection('dq_runs')
        .aggregate([
          { $sort: { check: 1, ranAt: -1 } },
          { $group: { _id: '$check', run: { $first: '$$ROOT' } } },
        ])
        .explain('executionStats'),
  },
];

const DQ_QUERIES: Query[] = [
  {
    name: 'dq: completeness, channel bookings without a reservation ($group + $lookup)',
    serves: 'reservations.uniq_channel_ref (index probe per booking)',
    run: (db) =>
      db
        .collection('raw_channel_bookings')
        .aggregate(channelOnlyPipeline(), { allowDiskUse: true })
        .explain('executionStats'),
  },
  {
    name: 'dq: volume anomaly (group per day + $setWindowFields)',
    serves: 'reservations (collscan: no index starts with bookedAt, 36k docs)',
    run: (db) =>
      db
        .collection('reservations')
        .aggregate(volumePipeline(new Date('2026-12-20T00:00:00Z')), { allowDiskUse: true })
        .explain('executionStats'),
  },
  {
    name: 'dq: reconciliation outliers (flag filter)',
    serves:
      'reservations (collscan; flag is rare enough that a multikey index on dq.flags would help at scale)',
    run: find('reservations', { 'dq.channelPriceDiffPct': { $ne: null } }),
  },
];

async function writeExplain(
  db: Db,
  file: string,
  title: string,
  queries: Query[],
  dbName: string,
): Promise<void> {
  const lines = [
    `# ${title}`,
    '',
    `Generated by \`npm run explain\` on database \`${dbName}\` (${await db.collection('reservations').countDocuments()} reservations, ${await db.collection('daily_metrics').countDocuments()} daily_metrics).`,
    'Read `totalKeysExamined` and `totalDocsExamined` against `nReturned`: a healthy index scan examines',
    'about as many keys/docs as it returns.',
    '',
    '| Query | Index used | nReturned | keys examined | docs examined | ms |',
    '|---|---|---:|---:|---:|---:|',
  ];
  for (const q of queries) {
    const s = summarise(await q.run(db));
    lines.push(
      `| ${q.name} | ${s.index} | ${s.nReturned} | ${s.totalKeysExamined} | ${s.totalDocsExamined} | ${s.executionTimeMillis} |`,
    );
    console.log(`${q.name}\n  expected: ${q.serves}\n  ${JSON.stringify(s)}`);
  }
  mkdirSync('docs/explain', { recursive: true });
  writeFileSync(`docs/explain/${file}`, lines.join('\n') + '\n');
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const { db, close } = await connect();
  try {
    await ensureIndexes(db, { ingestTtlDays: cfg.INGEST_TTL_DAYS });
    await writeExplain(
      db,
      'm3-normalise.md',
      'explain("executionStats"): normalise and reservations',
      QUERIES,
      cfg.MONGO_DB,
    );
    await writeExplain(
      db,
      'm4-metrics.md',
      'explain("executionStats"): metrics',
      METRIC_QUERIES,
      cfg.MONGO_DB,
    );
    await writeExplain(
      db,
      'm5-pickup.md',
      'explain("executionStats"): pickup',
      PICKUP_QUERIES,
      cfg.MONGO_DB,
    );
    await writeExplain(
      db,
      'm6-api.md',
      'explain("executionStats"): API queries',
      API_QUERIES,
      cfg.MONGO_DB,
    );
    await writeExplain(
      db,
      'm7-dq.md',
      'explain("executionStats"): data quality',
      DQ_QUERIES,
      cfg.MONGO_DB,
    );
  } finally {
    await close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
