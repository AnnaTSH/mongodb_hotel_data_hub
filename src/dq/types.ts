import type { Db } from 'mongodb';

export type CheckStatus = 'pass' | 'warn' | 'fail';

/** One document in `dq_runs` (SPEC 6.5). `_id` = `${check}|${yyyy-mm-dd of ranAt}` so a re-run replaces, never duplicates (D24). */
export interface CheckResult {
  _id?: string;
  check: string;
  status: CheckStatus;
  observed: Record<string, unknown>;
  threshold: Record<string, unknown>;
  sampleIds: string[];
  ranAt: Date;
}

export type CheckOutput = Omit<CheckResult, '_id' | 'ranAt' | 'check'>;

/** Shared inputs. `asOf` is the simulated "now" (never the wall clock, D6). */
export interface DqContext {
  asOf: Date;
  tolerancePct: number;
}

export type Check = (db: Db, ctx: DqContext) => Promise<CheckOutput>;

export const SAMPLE_SIZE = 10;

/** Tunable thresholds, in one place. Every one is echoed in the stored `threshold` field. */
export const THRESHOLDS = {
  freshnessMaxAgeHours: 24,
  completenessWarnRate: 0.05, // share of non-direct PMS reservations / channel bookings unmatched
  reconciliationWarnRate: 0.05, // share of matched bookings beyond price tolerance
  volumeWindowDays: 14, // rolling window of previous days
  volumeSigmas: 3,
  volumeMinMean: 10, // below this the band is meaningless
  volumeDropFrac: 0.9, // lower edge: mean - max(3 sigma, 90% of mean), so a near-zero day is caught
  volumeSpikeFrac: 1.5, // upper edge: mean + max(3 sigma, 150% of mean); the booking curve ramps up by design
  adrMinCents: 2_000,
  adrMaxCents: 100_000,
} as const;
