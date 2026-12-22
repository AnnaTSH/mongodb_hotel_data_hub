import type { Db } from 'mongodb';
import { DEFAULT_TOLERANCE_PCT } from '../normalise/canonical.js';
import { CHECKS } from './checks.js';
import type { CheckResult, DqContext } from './types.js';

export interface RunOptions {
  asOf: Date;
  tolerancePct?: number;
}

/**
 * Run every check and store one `dq_runs` document per check.
 * Idempotent (D24): `ranAt` is the simulated `asOf`, and `_id` is `${check}|${asOf day}`, so running
 * again on the same data replaces the same documents; a later `asOf` appends history.
 * A check that throws is recorded as `fail` with the error message, so one bad check never hides the rest.
 */
export async function runDq(db: Db, opts: RunOptions): Promise<CheckResult[]> {
  const ctx: DqContext = {
    asOf: opts.asOf,
    tolerancePct: opts.tolerancePct ?? DEFAULT_TOLERANCE_PCT,
  };
  const day = opts.asOf.toISOString().slice(0, 10);
  const results: CheckResult[] = [];
  for (const [check, fn] of Object.entries(CHECKS)) {
    let out;
    try {
      out = await fn(db, ctx);
    } catch (err) {
      out = {
        status: 'fail' as const,
        observed: { error: err instanceof Error ? err.message : String(err) },
        threshold: {},
        sampleIds: [],
      };
    }
    results.push({ _id: `${check}|${day}`, check, ...out, ranAt: opts.asOf });
  }
  await db.collection<CheckResult>('dq_runs').bulkWrite(
    results.map((r) => ({
      replaceOne: { filter: { _id: r._id }, replacement: r, upsert: true },
    })),
  );
  return results;
}
