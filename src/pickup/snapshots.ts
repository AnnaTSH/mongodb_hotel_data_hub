import type { Db } from 'mongodb';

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

/**
 * M5 learning checkpoint: YOUR first draft goes here.
 *
 * Goal: for each snapshotDate S in [from, to], read `reservations` and write one PickupSnapshot per
 * (propertyId, stayDate) for stayDate in [S, S + horizonDays), ending in $merge (idempotent).
 * Shape: src/pickup/types.ts. Expected values: test/pickup.test.ts.
 *
 * "On the books at the end of S" = booked on or before S AND not cancelled on or before S.
 * Booking time = `bookedAt`. Cancel time is approximated by `updatedAt` of a cancelled
 * reservation (decision D22). A non-cancelled reservation is never "cancelled by S".
 *
 * Hints:
 *  - Loop over snapshot days in TypeScript, one aggregation per day. Do not fan out all days at once.
 *  - Filter reservations on bookedAt first (index-friendly), then $unwind nightly, then keep only
 *    nights inside the horizon, then $group per (propertyId, stayDate).
 *  - Zero rows: stay dates with nothing booked must exist too. Look at $densify (and where
 *    the property list can come from).
 *  - Build `_id` and `daysOut` with $dateToString / $dateDiff; finish with $merge on _id.
 */
export function buildPickupSnapshots(db: Db, opts: SnapshotOptions): Promise<SnapshotSummary> {
  void db;
  void opts;
  return Promise.reject(
    new Error('TODO: write the pickup snapshot pipeline (M5 learning checkpoint)'),
  );
}
