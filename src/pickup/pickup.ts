import type { Db, Document } from 'mongodb';
import type { PickupRow } from './types.js';

export interface PickupQuery {
  propertyId?: string;
  /** Stay-date range, inclusive. */
  from: Date;
  to: Date;
  /** "Today": which snapshot to compare against its baseline. */
  snapshotDate: Date;
  /** N: baseline snapshot = snapshotDate minus N days. */
  days: number;
}

const DAY_MS = 86_400_000;

/**
 * Pickup(N) = rooms on the books for a stay date at `snapshotDate` minus at `snapshotDate - N days`.
 * Read straight from pickup_snapshots (two snapshot dates), no reservations involved.
 */
export function pickupPipeline(q: PickupQuery): Document[] {
  const baselineDate = new Date(q.snapshotDate.getTime() - q.days * DAY_MS);
  const isToday = { $eq: ['$snapshotDate', q.snapshotDate] };
  const isBase = { $eq: ['$snapshotDate', baselineDate] };
  return [
    // 1. Only the two snapshots we compare, for the stay-date range. Equality on property, range on
    //    stay date, then snapshot date: the order of uniq_property_stay_snapshot.
    {
      $match: {
        ...(q.propertyId ? { propertyId: q.propertyId } : {}),
        stayDate: { $gte: q.from, $lte: q.to },
        snapshotDate: { $in: [q.snapshotDate, baselineDate] },
      },
    },
    // 2. One document per (property, stayDate): pick each side with $cond. Counting the rows per side
    //    tells "baseline is 0 rooms" (row exists) apart from "baseline unknown" (no row).
    {
      $group: {
        _id: { propertyId: '$propertyId', stayDate: '$stayDate' },
        todayRows: { $sum: { $cond: [isToday, 1, 0] } },
        baseRows: { $sum: { $cond: [isBase, 1, 0] } },
        roomsToday: { $sum: { $cond: [isToday, '$roomsOnBooks', 0] } },
        revenueToday: { $sum: { $cond: [isToday, '$revenueOnBooks', 0] } },
        roomsBase: { $sum: { $cond: [isBase, '$roomsOnBooks', 0] } },
        revenueBase: { $sum: { $cond: [isBase, '$revenueOnBooks', 0] } },
      },
    },
    // 3. A stay date without a "today" snapshot is not part of the answer.
    { $match: { todayRows: { $gt: 0 } } },
    // 4. Difference, or null when the baseline row is missing (null, not 0: CLAUDE.md data rules).
    {
      $project: {
        _id: 0,
        propertyId: '$_id.propertyId',
        stayDate: '$_id.stayDate',
        snapshotDate: { $literal: q.snapshotDate },
        baselineDate: { $literal: baselineDate },
        roomsOnBooks: '$roomsToday',
        revenueOnBooks: '$revenueToday',
        pickupRooms: {
          $cond: [{ $gt: ['$baseRows', 0] }, { $subtract: ['$roomsToday', '$roomsBase'] }, null],
        },
        pickupRevenue: {
          $cond: [
            { $gt: ['$baseRows', 0] },
            { $subtract: ['$revenueToday', '$revenueBase'] },
            null,
          ],
        },
      },
    },
    { $sort: { propertyId: 1, stayDate: 1 } },
  ];
}

export function readPickup(db: Db, q: PickupQuery): Promise<PickupRow[]> {
  return db.collection('pickup_snapshots').aggregate<PickupRow>(pickupPipeline(q)).toArray();
}
