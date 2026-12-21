import type { Db } from 'mongodb';

export interface BuildOptions {
  /** "Today" for the maturing rule. Never new Date(): keeps re-runs identical (D6). */
  asOf: Date;
}

export interface BuildSummary {
  written: number;
}

/**
 * M4 learning checkpoint: YOUR first draft goes here.
 *
 * Goal: read `reservations`, write one DailyMetric per (propertyId, stayDate, channel) plus a
 * channel 'all' row, into `daily_metrics`, ending in $merge (idempotent: same _id, same content).
 * See src/metrics/types.ts for the output shape and test/metrics.test.ts for hand-computed values.
 */
export function buildDailyMetrics(db: Db, opts: BuildOptions): Promise<BuildSummary> {
  void db;
  void opts;
  return Promise.reject(
    new Error('TODO: write the daily_metrics pipeline (M4 learning checkpoint)'),
  );
}
