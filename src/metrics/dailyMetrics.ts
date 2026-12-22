import type { Db, Document } from 'mongodb';
import { MATURING_DAYS, SOLD_STATUSES, type DailyMetric } from './types.js';

export interface BuildOptions {
  /** "Today" for the maturing rule. Never new Date(): keeps re-runs identical (D6). */
  asOf: Date;
}

export interface BuildSummary {
  written: number;
  /** Rows that existed in daily_metrics but are no longer produced (e.g. everything got cancelled). */
  removed: number;
}

/**
 * The daily_metrics aggregation, without its final $merge (so it can also be explained and counted).
 * Input: reservations. Output: one DailyMetric per (property, stayDate, channel) plus a 'all' row.
 */
export function dailyMetricsPipeline(asOf: Date): Document[] {
  return [
    // 1. Keep only sold stays. First stage, so idx_sold_by_checkin (partial on these statuses) can serve it.
    { $match: { status: { $in: [...SOLD_STATUSES] } } },
    // 2. One document per sold room-night (a 3-night stay becomes 3 documents).
    { $unwind: '$nightly' },
    // 3. Channel grain: rooms sold and room revenue per property, night and channel.
    //    $dateTrunc pins the night to midnight UTC, so a stray time-of-day can never split a day in two.
    {
      $group: {
        _id: {
          propertyId: '$propertyId',
          stayDate: { $dateTrunc: { date: '$nightly.date', unit: 'day', timezone: 'UTC' } },
          channel: '$channel',
        },
        currency: { $first: '$revenue.currency' },
        roomsSold: { $sum: 1 },
        roomNet: { $sum: '$nightly.net' },
      },
    },
    // 4. Property-day grain: collect the channel rows and their totals. (A $facet here would put every
    //    row into one 16 MB document; a second $group scales and needs no extra pass.)
    {
      $group: {
        _id: { propertyId: '$_id.propertyId', stayDate: '$_id.stayDate' },
        currency: { $first: '$currency' },
        channels: {
          $push: { channel: '$_id.channel', roomsSold: '$roomsSold', roomNet: '$roomNet' },
        },
        totalSold: { $sum: '$roomsSold' },
        totalNet: { $sum: '$roomNet' },
      },
    },
    // 5. Fan out again: the channel rows plus one 'all' row, one document each.
    {
      $addFields: {
        rows: {
          $concatArrays: [
            '$channels',
            [{ channel: 'all', roomsSold: '$totalSold', roomNet: '$totalNet' }],
          ],
        },
      },
    },
    { $unwind: '$rows' },
    {
      $project: {
        propertyId: '$_id.propertyId',
        stayDate: '$_id.stayDate',
        currency: 1,
        channel: '$rows.channel',
        roomsSold: '$rows.roomsSold',
        roomNet: '$rows.roomNet',
      },
    },
    // 6. Inventory: sum of the property's room categories (null if the property has none).
    {
      $lookup: {
        from: 'room_categories',
        let: { propertyId: '$propertyId' },
        pipeline: [
          { $match: { $expr: { $eq: ['$propertyId', '$$propertyId'] } } },
          { $group: { _id: null, roomsAvailable: { $sum: '$roomsAvailable' } } },
        ],
        as: 'inventory',
      },
    },
    {
      $addFields: {
        roomsAvailable: { $ifNull: [{ $arrayElemAt: ['$inventory.roomsAvailable', 0] }, null] },
        // 7. Maturing: $dateDiff counts whole days from the stay date to asOf (negative for the future).
        //    Late cancellations can still change these days, so their ratios are unknown, not 0.
        maturing: {
          $lt: [
            { $dateDiff: { startDate: '$stayDate', endDate: asOf, unit: 'day' } },
            MATURING_DAYS,
          ],
        },
      },
    },
    // 8. Stable key (makes $merge idempotent) and the ratios. $cond returns null when a ratio is unknown.
    {
      $addFields: {
        _id: {
          $concat: [
            '$propertyId',
            '|',
            { $dateToString: { format: '%Y-%m-%d', date: '$stayDate', timezone: 'UTC' } },
            '|',
            '$channel',
          ],
        },
        occupancy: {
          $cond: [
            { $gt: ['$roomsAvailable', 0] },
            { $round: [{ $divide: ['$roomsSold', '$roomsAvailable'] }, 4] },
            null,
          ],
        },
        adr: {
          $cond: [
            { $and: [{ $gt: ['$roomsSold', 0] }, { $not: ['$maturing'] }] },
            { $round: [{ $divide: ['$roomNet', '$roomsSold'] }, 0] },
            null,
          ],
        },
        revpar: {
          $cond: [
            { $and: [{ $gt: ['$roomsAvailable', 0] }, { $not: ['$maturing'] }] },
            { $round: [{ $divide: ['$roomNet', '$roomsAvailable'] }, 0] },
            null,
          ],
        },
      },
    },
    // 9. Window stage: per (property, channel) walk the days in order.
    //    roomNetRunning = running total of room revenue; adr7d = average ADR over the 7 calendar days
    //    ending at this day. A "range" window on a date counts days, so a gap does not stretch it;
    //    $avg skips null ADRs.
    {
      $setWindowFields: {
        partitionBy: { propertyId: '$propertyId', channel: '$channel' },
        sortBy: { stayDate: 1 },
        output: {
          roomNetRunning: { $sum: '$roomNet', window: { documents: ['unbounded', 'current'] } },
          adr7d: { $avg: '$adr', window: { range: [-6, 0], unit: 'day' } },
        },
      },
    },
    // 10. Round the average; a maturing day has no trustworthy average either.
    {
      $addFields: {
        adr7d: { $cond: ['$maturing', null, { $round: ['$adr7d', 0] }] },
      },
    },
    // 11. Final shape (drops helper fields such as inventory and channels).
    {
      $project: {
        _id: 1,
        propertyId: 1,
        stayDate: 1,
        channel: 1,
        currency: 1,
        roomsSold: 1,
        roomsAvailable: 1,
        roomNet: 1,
        occupancy: 1,
        adr: 1,
        revpar: 1,
        adr7d: 1,
        roomNetRunning: 1,
        maturing: 1,
      },
    },
  ];
}

/**
 * Rebuild daily_metrics. Idempotent: same input and asOf give the same documents, and $merge
 * replaces by _id. Rows that are no longer produced are removed, so the collection always equals
 * the pipeline output (assumes one writer at a time, like every other CLI command here).
 */
export async function buildDailyMetrics(db: Db, opts: BuildOptions): Promise<BuildSummary> {
  const reservations = db.collection('reservations');
  const pipeline = dailyMetricsPipeline(opts.asOf);

  // The ids this run produces. $merge cannot report them, and we need them to find stale rows.
  const ids = (
    await reservations.aggregate<{ _id: string }>([...pipeline, { $project: { _id: 1 } }]).toArray()
  ).map((d) => d._id);

  await reservations
    .aggregate<DailyMetric>([
      ...pipeline,
      // 12. Materialise: upsert by _id, replacing the old row.
      {
        $merge: {
          into: 'daily_metrics',
          on: '_id',
          whenMatched: 'replace',
          whenNotMatched: 'insert',
        },
      },
    ])
    .toArray();

  const stale = await db.collection('daily_metrics').deleteMany({ _id: { $nin: ids as never[] } });
  return { written: ids.length, removed: stale.deletedCount };
}
