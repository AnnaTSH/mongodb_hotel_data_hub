import type { Document } from 'mongodb';
import { RAW_COLLECTION } from '../ingest/ingest.js';
import type { SourceName } from '../ingest/schemas.js';
import { SAMPLE_SIZE, THRESHOLDS, type Check, type CheckStatus } from './types.js';

const DAY_MS = 86_400_000;
const SOURCES: SourceName[] = ['pms', 'channel', 'rates'];
const dayStr = (d: Date): string => d.toISOString().slice(0, 10);
const rate = (n: number, d: number): number => (d === 0 ? 0 : n / d);
const worst = (...s: CheckStatus[]): CheckStatus =>
  s.includes('fail') ? 'fail' : s.includes('warn') ? 'warn' : 'pass';

// ---------------------------------------------------------------------------------------------
// 1. Freshness
// ---------------------------------------------------------------------------------------------

/**
 * Each source must have delivered a batch within 24 h of `asOf` (fail), and a source must not have
 * silent days between its first and last batch (warn: the generator's freshness gap).
 * Reads `ingestion_batches` (a few hundred tiny docs), so no index is needed.
 */
export const freshness: Check = async (db, ctx) => {
  const perSource: Record<string, unknown> = {};
  const gaps: string[] = [];
  let status: CheckStatus = 'pass';
  for (const source of SOURCES) {
    // $group: one pass gives first/last batch date and the set of delivered days for this source.
    const [agg] = await db
      .collection('ingestion_batches')
      .aggregate<{ first: string; last: string; days: string[] }>([
        { $match: { source, batchDate: { $ne: 'unknown' } } },
        {
          $group: {
            _id: null,
            first: { $min: '$batchDate' },
            last: { $max: '$batchDate' },
            days: { $addToSet: '$batchDate' },
          },
        },
      ])
      .toArray();
    if (!agg) {
      perSource[source] = { lastBatch: null };
      status = 'fail'; // never delivered anything
      continue;
    }
    const delivered = new Set(agg.days);
    const missing: string[] = [];
    for (
      let t = Date.parse(`${agg.first}T00:00:00Z`);
      t <= Date.parse(`${agg.last}T00:00:00Z`);
      t += DAY_MS
    ) {
      const d = dayStr(new Date(t));
      if (!delivered.has(d)) missing.push(d);
    }
    // A batch dated D counts as delivered at the end of D; age is measured from then.
    const ageHours = (ctx.asOf.getTime() + DAY_MS - (Date.parse(agg.last) + DAY_MS)) / 3_600_000;
    const stale = ageHours > THRESHOLDS.freshnessMaxAgeHours;
    perSource[source] = { lastBatch: agg.last, ageHours, gapDays: missing };
    if (stale) status = 'fail';
    else if (missing.length > 0 && status === 'pass') status = 'warn';
    gaps.push(...missing.map((d) => `${source}:${d}`));
  }
  return {
    status,
    observed: perSource,
    threshold: { maxAgeHours: THRESHOLDS.freshnessMaxAgeHours, gapDaysAllowed: 0 },
    sampleIds: gaps.slice(0, SAMPLE_SIZE),
  };
};

// ---------------------------------------------------------------------------------------------
// 2. Completeness
// ---------------------------------------------------------------------------------------------

/** Raw channel bookingRefs with no canonical reservation. Runs on raw_channel_bookings. */
export const channelOnlyPipeline = (): Document[] => [
  // $group: bookings have several versions; keep one row per bookingRef.
  { $group: { _id: '$sourceId' } },
  // $lookup on the unique sparse index keys.channelRef: an index probe per booking, not a scan.
  {
    $lookup: {
      from: 'reservations',
      localField: '_id',
      foreignField: 'keys.channelRef',
      pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }],
      as: 'match',
    },
  },
  // $match: keep only bookings with no canonical reservation.
  { $match: { match: { $size: 0 } } },
  { $sort: { _id: 1 } },
];

/**
 * Non-direct PMS reservations need a channel booking and vice versa.
 * PMS side: normalise already flags `pms_missing_in_channel`.
 * Channel side: raw bookingRefs not present in reservations.keys.channelRef (those never became a
 * reservation, so only the raw layer knows them).
 */
export const completeness: Check = async (db) => {
  const reservations = db.collection('reservations');
  const nonDirect = await reservations.countDocuments({ channel: { $ne: 'direct' } });
  const pmsMissing = await reservations
    .find({ 'dq.flags': 'pms_missing_in_channel' })
    .project({ _id: 1 })
    .toArray();

  const channelOnly = await db
    .collection(RAW_COLLECTION.channel)
    .aggregate<Document>(channelOnlyPipeline())
    .toArray();
  const channelTotal = (
    await db
      .collection(RAW_COLLECTION.channel)
      .aggregate<Document>([{ $group: { _id: '$sourceId' } }, { $count: 'n' }])
      .toArray()
  )[0]?.n as number | undefined;

  const pmsRate = rate(pmsMissing.length, nonDirect);
  const chRate = rate(channelOnly.length, channelTotal ?? 0);
  const t = THRESHOLDS.completenessWarnRate;
  const status: CheckStatus =
    pmsMissing.length + channelOnly.length === 0
      ? 'pass'
      : Math.max(pmsRate, chRate) > t
        ? 'fail'
        : 'warn';
  return {
    status,
    observed: {
      nonDirectPmsReservations: nonDirect,
      pmsMissingInChannel: pmsMissing.length,
      pmsMissingRate: pmsRate,
      channelBookings: channelTotal ?? 0,
      channelOnly: channelOnly.length,
      channelOnlyRate: chRate,
    },
    threshold: { passAt: 0, failAboveRate: t },
    sampleIds: [
      ...pmsMissing.slice(0, SAMPLE_SIZE / 2).map((d) => String(d._id)),
      ...channelOnly.slice(0, SAMPLE_SIZE / 2).map((d) => String(d._id)),
    ],
  };
};

// ---------------------------------------------------------------------------------------------
// 3. Reconciliation
// ---------------------------------------------------------------------------------------------

/**
 * PMS vs channel price. `dq.channelPriceDiffPct` is set by normalise on every matched reservation
 * (relative to PMS room price incl. tax); outliers carry the `channel_price_beyond_tolerance` flag.
 * Amount is approximated as |diff %| of room net revenue (we do not store the gross room total).
 */
export const reconciliation: Check = async (db, ctx) => {
  const [r] = await db
    .collection('reservations')
    .aggregate<{ matched: number; outliers: number; amount: number; ids: string[] }>([
      // $match: reservations that have a channel booking with a computable diff.
      { $match: { 'dq.channelPriceDiffPct': { $ne: null } } },
      {
        $group: {
          _id: null,
          matched: { $sum: 1 },
          // $cond: count only those beyond tolerance.
          outliers: {
            $sum: {
              $cond: [{ $gt: [{ $abs: '$dq.channelPriceDiffPct' }, ctx.tolerancePct] }, 1, 0],
            },
          },
          amount: {
            $sum: {
              $cond: [
                { $gt: [{ $abs: '$dq.channelPriceDiffPct' }, ctx.tolerancePct] },
                {
                  $multiply: [
                    { $abs: '$dq.channelPriceDiffPct' },
                    { $divide: ['$revenue.roomNet', 100] },
                  ],
                },
                0,
              ],
            },
          },
          ids: {
            $push: {
              $cond: [
                { $gt: [{ $abs: '$dq.channelPriceDiffPct' }, ctx.tolerancePct] },
                '$keys.channelRef',
                '$$REMOVE',
              ],
            },
          },
        },
      },
    ])
    .toArray();
  const matched = r?.matched ?? 0;
  const outliers = r?.outliers ?? 0;
  const t = THRESHOLDS.reconciliationWarnRate;
  const status: CheckStatus =
    outliers === 0 ? 'pass' : rate(outliers, matched) > t ? 'fail' : 'warn';
  return {
    status,
    observed: {
      matchedBookings: matched,
      outlierCount: outliers,
      outlierRate: rate(outliers, matched),
      outlierAmountCents: Math.round(r?.amount ?? 0),
    },
    threshold: { tolerancePct: ctx.tolerancePct, failAboveRate: t },
    sampleIds: (r?.ids ?? []).slice(0, SAMPLE_SIZE),
  };
};

// ---------------------------------------------------------------------------------------------
// 4. Duplicates
// ---------------------------------------------------------------------------------------------

/**
 * Canonical: no key may appear on two reservations (the unique index guards channelRef; pms and
 * pmsNumber are checked here). Raw: duplicates / received from ingestion_batches. Raw duplicates are
 * expected and handled by idempotent ingest, so they only warn.
 */
export const duplicates: Check = async (db) => {
  const dupGroups = async (field: string): Promise<{ _id: string; n: number }[]> =>
    db
      .collection('reservations')
      .aggregate<{ _id: string; n: number }>([
        // $match: skip reservations without this key (unmatched / keyless).
        { $match: { [field]: { $exists: true, $ne: null } } },
        // $group + $match: a key seen twice is a duplicate.
        { $group: { _id: `$${field}`, n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
      ])
      .toArray();
  const byPms = await dupGroups('keys.pms');
  const byNumber = await dupGroups('keys.pmsNumber');
  const byChannel = await dupGroups('keys.channelRef');
  const canonical = byPms.length + byNumber.length + byChannel.length;

  const [raw] = await db
    .collection('ingestion_batches')
    .aggregate<{ received: number; duplicates: number }>([
      {
        $group: { _id: null, received: { $sum: '$received' }, duplicates: { $sum: '$duplicates' } },
      },
    ])
    .toArray();
  const rawRate = rate(raw?.duplicates ?? 0, raw?.received ?? 0);
  const status: CheckStatus = canonical > 0 ? 'fail' : (raw?.duplicates ?? 0) > 0 ? 'warn' : 'pass';
  return {
    status,
    observed: {
      canonicalDuplicateKeys: canonical,
      rawReceived: raw?.received ?? 0,
      rawDuplicates: raw?.duplicates ?? 0,
      rawDuplicateRate: rawRate,
    },
    threshold: { canonicalDuplicatesAllowed: 0, rawDuplicatesWarnAbove: 0 },
    sampleIds: [...byPms, ...byNumber, ...byChannel].slice(0, SAMPLE_SIZE).map((d) => d._id),
  };
};

// ---------------------------------------------------------------------------------------------
// 5. Schema drift
// ---------------------------------------------------------------------------------------------

const EXPECTED_FIELDS: Record<SourceName, { required: string[]; optional: string[] }> = {
  pms: {
    required: [
      'id',
      'propertyId',
      'state',
      'createdUtc',
      'updatedUtc',
      'startUtc',
      'endUtc',
      'adults',
      'items',
    ],
    optional: ['number', 'roomCategoryId', 'channel', 'children', 'guestId'],
  },
  channel: {
    required: ['bookingRef', 'status', 'checkIn', 'checkOut', 'totalPrice'],
    optional: [
      'pmsConfirmationNumber',
      'hotelCode',
      'source',
      'bookedAt',
      'modifiedAt',
      'roomType',
      'commissionPct',
    ],
  },
  rates: {
    required: ['date', 'propertyId', 'roomCategory', 'publishedRate', 'roomsAvailable'],
    optional: ['compSetAvgRate'],
  },
};

/**
 * Field-set scan of the raw payloads: which top-level keys occur, in how many docs, and from which
 * batch date. Unknown keys (new field), expected keys that disappear (renamed) and the reject count
 * are reported. Warn on any finding; a rejected record alone is also a warning, never a crash.
 */
export const schemaDrift: Check = async (db) => {
  const findings: Record<string, unknown> = {};
  const samples: string[] = [];
  for (const source of SOURCES) {
    const known = new Set([
      ...EXPECTED_FIELDS[source].required,
      ...EXPECTED_FIELDS[source].optional,
    ]);
    const optional = new Set(EXPECTED_FIELDS[source].optional);
    const rows = await db
      .collection(RAW_COLLECTION[source])
      .aggregate<{ _id: string; docs: number; firstSeen: string; lastSeen: string }>([
        // $project: payload keys as an array of strings ($objectToArray) ...
        {
          $project: {
            keys: { $map: { input: { $objectToArray: '$payload' }, in: '$$this.k' } },
            d: '$_ingest.batchDate',
          },
        },
        // ... $unwind + $group: per field, how many docs carry it and over which batch dates.
        { $unwind: '$keys' },
        {
          $group: {
            _id: '$keys',
            docs: { $sum: 1 },
            firstSeen: { $min: '$d' },
            lastSeen: { $max: '$d' },
          },
        },
      ])
      .toArray();
    const total = await db.collection(RAW_COLLECTION[source]).estimatedDocumentCount();
    const seen = new Map(rows.map((r) => [r._id, r]));
    const unknownFields = rows
      .filter((r) => !known.has(r._id))
      .sort((a, b) => a._id.localeCompare(b._id))
      .map((r) => ({ field: r._id, docs: r.docs, firstSeen: r.firstSeen }));
    // Vanished: a required field seen nowhere, or any expected field whose last sighting is more than
    // 7 days before the source's last batch (a rename or removal; the margin avoids rare-field noise).
    const lastBatch = rows.reduce((m, r) => (r.lastSeen > m ? r.lastSeen : m), '');
    const cutoff = lastBatch ? dayStr(new Date(Date.parse(lastBatch) - 7 * DAY_MS)) : '';
    const vanished = [...known]
      .map((field) => ({ field, lastSeen: seen.get(field)?.lastSeen ?? null }))
      .filter(({ field, lastSeen }) =>
        lastSeen === null ? !optional.has(field) && total > 0 : lastSeen < cutoff,
      );
    findings[source] = { unknownFields, vanishedFields: vanished };
    samples.push(
      ...unknownFields.map((u) => `${source}:+${u.field}`),
      ...vanished.map((v) => `${source}:-${v.field}`),
    );
  }
  const rejects = await db.collection('raw_rejects').countDocuments();
  const any = samples.length > 0 || rejects > 0;
  return {
    status: any ? 'warn' : 'pass',
    observed: { ...findings, rejectedRecords: rejects },
    threshold: { unknownFieldsAllowed: 0, vanishedFieldsAllowed: 0, rejectsAllowed: 0 },
    sampleIds: samples.slice(0, SAMPLE_SIZE),
  };
};

// ---------------------------------------------------------------------------------------------
// 6. Referential integrity
// ---------------------------------------------------------------------------------------------

/** Every reservation must point at a known property and room category. */
export const referentialIntegrity: Check = async (db) => {
  const bad = await db
    .collection('reservations')
    .aggregate<{ _id: string; why: string[] }>([
      // $lookup (property): _id lookup, always index-backed.
      {
        $lookup: {
          from: 'properties',
          localField: 'propertyId',
          foreignField: '_id',
          pipeline: [{ $project: { _id: 1 } }],
          as: 'p',
        },
      },
      // $lookup (category): room_categories carries a `key` (canonical name) per property.
      {
        $lookup: {
          from: 'room_categories',
          let: { pid: '$propertyId', cat: '$roomCategory' },
          pipeline: [
            {
              $match: {
                $expr: { $and: [{ $eq: ['$propertyId', '$$pid'] }, { $eq: ['$key', '$$cat'] }] },
              },
            },
            { $project: { _id: 1 } },
          ],
          as: 'c',
        },
      },
      // $addFields + $match: collect the reasons, keep only broken reservations.
      {
        $addFields: {
          why: {
            $concatArrays: [
              { $cond: [{ $eq: [{ $size: '$p' }, 0] }, ['property'], []] },
              { $cond: [{ $eq: [{ $size: '$c' }, 0] }, ['room_category'], []] },
            ],
          },
        },
      },
      { $match: { 'why.0': { $exists: true } } },
      { $project: { why: 1 } },
      { $limit: 1000 },
    ])
    .toArray();
  return {
    status: bad.length > 0 ? 'fail' : 'pass',
    observed: {
      brokenReservations: bad.length,
      unknownProperty: bad.filter((b) => b.why.includes('property')).length,
      unknownRoomCategory: bad.filter((b) => b.why.includes('room_category')).length,
    },
    threshold: { allowed: 0 },
    sampleIds: bad.slice(0, SAMPLE_SIZE).map((b) => String(b._id)),
  };
};

// ---------------------------------------------------------------------------------------------
// 7. Volume anomaly
// ---------------------------------------------------------------------------------------------

/** Bookings per day with the rolling mean/sd of the previous days. Runs on reservations. */
export const volumePipeline = (asOf: Date): Document[] => [
  // $match: bookings made before asOf (the last day may be partial).
  { $match: { bookedAt: { $lt: asOf } } },
  // $group: bookings per UTC day (dateTrunc).
  { $group: { _id: { $dateTrunc: { date: '$bookedAt', unit: 'day' } }, n: { $sum: 1 } } },
  // $setWindowFields: mean and stddev of the 14 days BEFORE each day (current row excluded).
  {
    $setWindowFields: {
      sortBy: { _id: 1 },
      output: {
        mean: {
          $avg: '$n',
          window: { range: [-THRESHOLDS.volumeWindowDays, -1], unit: 'day' },
        },
        sd: {
          $stdDevPop: '$n',
          window: { range: [-THRESHOLDS.volumeWindowDays, -1], unit: 'day' },
        },
      },
    },
  },
  { $project: { _id: 0, day: '$_id', n: 1, mean: 1, sd: 1 } },
  { $sort: { day: 1 } },
];

/**
 * Daily booking counts (by bookedAt) against a rolling band over the previous 14 days (mean and
 * sigma; edges widened to a relative floor, see below). Days with fewer than `volumeMinMean` expected bookings are not judged.
 * The most recent day (asOf) is excluded: it may be a partial day.
 */
export const volumeAnomaly: Check = async (db, ctx) => {
  const rows = await db
    .collection('reservations')
    .aggregate<{ day: Date; n: number; mean: number | null; sd: number | null }>(
      volumePipeline(ctx.asOf),
    )
    .toArray();
  const k = THRESHOLDS.volumeSigmas;
  // Band edges are trend-tolerant: bookings ramp up structurally, so a pure 3-sigma band lags the trend
  // and flags healthy growth (seen on clean data). Sigma only matters where it exceeds the relative floor.
  const flagged = rows.filter((r) => {
    if (r.mean === null || r.sd === null || r.mean < THRESHOLDS.volumeMinMean) return false;
    const low = r.mean - Math.max(k * r.sd, THRESHOLDS.volumeDropFrac * r.mean);
    const high = r.mean + Math.max(k * r.sd, THRESHOLDS.volumeSpikeFrac * r.mean);
    return r.n < low || r.n > high;
  });
  return {
    status: flagged.length > 0 ? 'warn' : 'pass',
    observed: {
      daysChecked: rows.length,
      anomalousDays: flagged.length,
      worst: flagged
        .slice(0, 5)
        .map((r) => ({ day: dayStr(r.day), n: r.n, mean: Math.round((r.mean ?? 0) * 10) / 10 })),
    },
    threshold: {
      windowDays: THRESHOLDS.volumeWindowDays,
      sigmas: k,
      minMean: THRESHOLDS.volumeMinMean,
    },
    sampleIds: flagged.slice(0, SAMPLE_SIZE).map((r) => dayStr(r.day)),
  };
};

// ---------------------------------------------------------------------------------------------
// 8. Metric sanity
// ---------------------------------------------------------------------------------------------

/** Occupancy must lie in [0, 1] (fail above 100%) and ADR within a plausible range (warn). */
export const metricSanity: Check = async (db) => {
  const [r] = await db
    .collection('daily_metrics')
    .aggregate<{ rows: number; over: number; negative: number; adrOut: number; ids: string[] }>([
      {
        $group: {
          _id: null,
          rows: { $sum: 1 },
          over: { $sum: { $cond: [{ $gt: ['$occupancy', 1] }, 1, 0] } },
          negative: {
            $sum: {
              $cond: [{ $and: [{ $ne: ['$occupancy', null] }, { $lt: ['$occupancy', 0] }] }, 1, 0],
            },
          },
          // null ADR (maturing / nothing sold) is not judged: comparisons with null are false here.
          adrOut: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $ne: ['$adr', null] },
                    {
                      $or: [
                        { $lt: ['$adr', THRESHOLDS.adrMinCents] },
                        { $gt: ['$adr', THRESHOLDS.adrMaxCents] },
                      ],
                    },
                  ],
                },
                1,
                0,
              ],
            },
          },
          ids: {
            $push: {
              $cond: [
                {
                  $and: [
                    { $ne: ['$occupancy', null] },
                    { $or: [{ $gt: ['$occupancy', 1] }, { $lt: ['$occupancy', 0] }] },
                  ],
                },
                '$_id',
                '$$REMOVE',
              ],
            },
          },
        },
      },
    ])
    .toArray();
  const rows = r?.rows ?? 0;
  const bad = (r?.over ?? 0) + (r?.negative ?? 0);
  const status: CheckStatus =
    rows === 0 ? 'fail' : worst(bad > 0 ? 'fail' : 'pass', (r?.adrOut ?? 0) > 0 ? 'warn' : 'pass');
  return {
    status,
    observed: {
      rows,
      occupancyOver100: r?.over ?? 0,
      occupancyNegative: r?.negative ?? 0,
      adrOutOfRange: r?.adrOut ?? 0,
    },
    threshold: { occupancy: [0, 1], adrCents: [THRESHOLDS.adrMinCents, THRESHOLDS.adrMaxCents] },
    sampleIds: (r?.ids ?? []).slice(0, SAMPLE_SIZE),
  };
};

export const CHECKS: Record<string, Check> = {
  freshness,
  completeness,
  reconciliation,
  duplicates,
  schema_drift: schemaDrift,
  referential_integrity: referentialIntegrity,
  volume_anomaly: volumeAnomaly,
  metric_sanity: metricSanity,
};
