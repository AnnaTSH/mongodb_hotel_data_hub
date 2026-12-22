import type { Db, Document } from 'mongodb';

export interface SnapshotOptions {
  /** First and last snapshot day to (re)build, inclusive, midnight UTC. Never new Date() (D6). */
  from: Date;
  to: Date;
  horizonDays: number;
}

export interface SnapshotSummary {
  snapshots: number; // snapshot days processed
  written: number; // documents merged into pickup_snapshots
}

const DAY_MS = 86_400_000;

/**
 * The snapshot aggregation for ONE snapshot day, without its final $merge (so it can be explained).
 * Input: reservations. Output: one PickupSnapshot per (property, stayDate in [S, S + horizon)).
 *
 * "On the books at the end of S" = booked on or before S AND not cancelled on or before S.
 * Cancel time is approximated by `updatedAt` of a cancelled reservation (D22).
 */
export function pickupSnapshotPipeline(snapshotDate: Date, horizonDays: number): Document[] {
  const dayEnd = new Date(snapshotDate.getTime() + DAY_MS); // exclusive end of S
  const horizonEnd = new Date(snapshotDate.getTime() + horizonDays * DAY_MS); // exclusive end of horizon
  return [
    // 1. Reservations that could matter: booked by the end of S, stay overlaps the horizon, and either
    //    still alive or cancelled only after S. checkIn < horizonEnd is the index-friendly range part.
    {
      $match: {
        bookedAt: { $lt: dayEnd },
        checkIn: { $lt: horizonEnd },
        checkOut: { $gt: snapshotDate },
        $or: [{ status: { $ne: 'cancelled' } }, { updatedAt: { $gte: dayEnd } }],
      },
    },
    // 2. One document per room-night.
    { $unwind: '$nightly' },
    // 3. Keep only the nights inside the horizon (a long stay can start before S or run past the horizon).
    { $match: { 'nightly.date': { $gte: snapshotDate, $lt: horizonEnd } } },
    // 4. Slim, uniform shape so step 5 can add rows of the same shape.
    {
      $project: {
        _id: 0,
        propertyId: 1,
        stayDate: { $dateTrunc: { date: '$nightly.date', unit: 'day', timezone: 'UTC' } },
        roomsOnBooks: { $literal: 1 },
        revenueOnBooks: '$nightly.net',
      },
    },
    // 5. One zero row per property on day S. It guarantees every property has a partition for
    //    $densify even when nothing is booked, and adds 0 to a real row if there is one.
    {
      $unionWith: {
        coll: 'properties',
        pipeline: [
          {
            $project: {
              _id: 0,
              propertyId: '$_id',
              stayDate: { $literal: snapshotDate },
              roomsOnBooks: { $literal: 0 },
              revenueOnBooks: { $literal: 0 },
            },
          },
        ],
      },
    },
    // 6. Rooms and room revenue per property and stay date.
    {
      $group: {
        _id: { propertyId: '$propertyId', stayDate: '$stayDate' },
        roomsOnBooks: { $sum: '$roomsOnBooks' },
        revenueOnBooks: { $sum: '$revenueOnBooks' },
      },
    },
    {
      $project: {
        _id: 0,
        propertyId: '$_id.propertyId',
        stayDate: '$_id.stayDate',
        roomsOnBooks: 1,
        revenueOnBooks: 1,
      },
    },
    // 7. Fill the gaps: a row for every day in [S, horizonEnd) per property (bounds: upper end exclusive).
    {
      $densify: {
        field: 'stayDate',
        partitionByFields: ['propertyId'],
        range: { step: 1, unit: 'day', bounds: [snapshotDate, horizonEnd] },
      },
    },
    // 8. Added rows have no counts: a known zero. Then the stable key (makes $merge idempotent),
    //    the snapshot date and how many days ahead the stay date is.
    {
      $project: {
        _id: {
          $concat: [
            '$propertyId',
            '|',
            { $dateToString: { format: '%Y-%m-%d', date: snapshotDate, timezone: 'UTC' } },
            '|',
            { $dateToString: { format: '%Y-%m-%d', date: '$stayDate', timezone: 'UTC' } },
          ],
        },
        propertyId: 1,
        snapshotDate: { $literal: snapshotDate },
        stayDate: 1,
        daysOut: { $dateDiff: { startDate: snapshotDate, endDate: '$stayDate', unit: 'day' } },
        roomsOnBooks: { $ifNull: ['$roomsOnBooks', 0] },
        revenueOnBooks: { $ifNull: ['$revenueOnBooks', 0] },
      },
    },
  ];
}

/**
 * Replay: build the snapshots for every day in [from, to]. Idempotent: each day's rows have stable
 * _ids and are replaced, and rows outside the day's window (a smaller horizon than before) are removed.
 * Reconstructed from `reservations`, not re-ingested (D22).
 */
export async function buildPickupSnapshots(
  db: Db,
  opts: SnapshotOptions,
): Promise<SnapshotSummary> {
  const reservations = db.collection('reservations');
  const snapshots = db.collection('pickup_snapshots');
  let days = 0;
  for (let t = opts.from.getTime(); t <= opts.to.getTime(); t += DAY_MS) {
    const snapshotDate = new Date(t);
    const horizonEnd = new Date(t + opts.horizonDays * DAY_MS);
    await reservations
      .aggregate([
        ...pickupSnapshotPipeline(snapshotDate, opts.horizonDays),
        // 9. Materialise: upsert by _id, replacing the old row.
        {
          $merge: {
            into: 'pickup_snapshots',
            on: '_id',
            whenMatched: 'replace',
            whenNotMatched: 'insert',
          },
        },
      ])
      .toArray();
    // Rows from an earlier run with a larger horizon would otherwise survive.
    await snapshots.deleteMany({
      snapshotDate,
      $or: [{ stayDate: { $lt: snapshotDate } }, { stayDate: { $gte: horizonEnd } }],
    });
    days += 1;
  }
  const written = await snapshots.countDocuments({
    snapshotDate: { $gte: opts.from, $lte: opts.to },
  });
  return { snapshots: days, written };
}
