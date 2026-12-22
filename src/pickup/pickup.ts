import type { Db } from 'mongodb';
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

/**
 * M5 learning checkpoint: YOUR first draft goes here (the read side, used by /metrics/pickup in M6).
 *
 * Goal: for stay dates in [from, to], return roomsOnBooks/revenueOnBooks from snapshotDate plus
 * pickup = today minus baseline. pickupRooms / pickupRevenue are null when the baseline snapshot has no row
 * for that stay date (e.g. it was beyond the horizon back then).
 *
 * Hints: $match the two snapshot dates with $in, $group per (property, stayDate) using $cond to
 * pick each side, or $lookup with a pipeline. Index: (propertyId, stayDate, snapshotDate).
 */
export function readPickup(db: Db, q: PickupQuery): Promise<PickupRow[]> {
  void db;
  void q;
  return Promise.reject(new Error('TODO: write the pickup read pipeline (M5 learning checkpoint)'));
}
