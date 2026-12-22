/** Default look-ahead: stay dates from the snapshot day up to (not including) snapshotDate + 90 days. */
export const DEFAULT_HORIZON_DAYS = 90;

/**
 * One document per (propertyId, snapshotDate, stayDate): what was on the books for that stay date
 * at the END of snapshotDate (a booking made on snapshotDate counts; a cancellation made on
 * snapshotDate already removed it).
 *
 * A row exists for EVERY stay date in the horizon, also when nothing is booked (rooms 0, revenue 0).
 * That 0 is a known fact, unlike "no row", which means "no snapshot was taken" (pickup returns null).
 */
export interface PickupSnapshot {
  _id: string; // `${propertyId}|${yyyy-mm-dd snapshot}|${yyyy-mm-dd stay}`, stable so $merge is idempotent
  propertyId: string;
  snapshotDate: Date; // midnight UTC
  stayDate: Date; // midnight UTC, snapshotDate <= stayDate < snapshotDate + horizonDays
  daysOut: number; // whole days from snapshotDate to stayDate (0 = tonight)
  roomsOnBooks: number; // sold room-nights for that stay date
  revenueOnBooks: number; // integer cents, room net (extras excluded, same as daily_metrics)
}

/** Result of the pickup read for one stay date. Null, not 0, when the baseline snapshot is unknown. */
export interface PickupRow {
  propertyId: string;
  stayDate: Date;
  snapshotDate: Date; // "today": the later snapshot
  baselineDate: Date; // snapshotDate minus N days
  roomsOnBooks: number;
  revenueOnBooks: number;
  pickupRooms: number | null; // roomsOnBooks today minus roomsOnBooks at baselineDate
  pickupRevenue: number | null; // cents
}
