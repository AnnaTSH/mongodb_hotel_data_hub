import { rmSync } from 'node:fs';
import type { Db } from 'mongodb';
import { connect } from '../db.js';
import { ensureIndexes } from '../db/indexes.js';
import { runDq } from '../dq/run.js';
import type { CheckResult } from '../dq/types.js';
import { generate, writeFiles, DEFAULT_AS_OF, type Manifest } from '../generator/index.js';
import { parseDefects } from '../generator/defects.js';
import { ingestDirectory } from '../ingest/directory.js';
import { buildDailyMetrics } from '../metrics/dailyMetrics.js';
import { normalise } from '../normalise/normalise.js';
import { buildPickupSnapshots } from '../pickup/snapshots.js';
import { DEFAULT_HORIZON_DAYS } from '../pickup/types.js';
import { overallStatus } from '../api/routes/dq.js';

export const DEMO_DB = 'hotel_hub_demo';
const DAY_MS = 86_400_000;

/**
 * The ONLY database the demo may drop. Anything that does not look like a demo database is refused,
 * so a typo or a stray MONGO_DB can never wipe real data (CLAUDE.md: no drops outside named dev commands).
 */
export function assertDemoDbName(name: string): void {
  if (!/^hotel_hub_demo(_[a-z0-9_]+)?$/.test(name))
    throw new Error(
      `Refusing to drop "${name}": demo databases must be named hotel_hub_demo[_suffix]`,
    );
}

export interface DemoOptions {
  seed: number;
  scale: 'default' | 'small';
  defects: string;
  asOf?: string;
  dbName?: string;
  /** Where generated files go (deleted and recreated). */
  outDir?: string;
}

export interface DemoResult {
  dbName: string;
  stages: { stage: string; ms: number; detail: string }[];
  dq: CheckResult[];
  overall: string;
  manifest: Manifest;
  counts: Record<string, number>;
}

async function timed<T>(
  stages: DemoResult['stages'],
  stage: string,
  fn: () => Promise<T> | T,
  detail: (r: T) => string,
): Promise<T> {
  const t0 = Date.now();
  const r = await fn();
  stages.push({ stage, ms: Date.now() - t0, detail: detail(r) });
  return r;
}

/** generate -> ingest -> normalise -> metrics -> pickup -> dq on a freshly dropped demo database. */
export async function runDemo(opts: DemoOptions): Promise<DemoResult> {
  const dbName = opts.dbName ?? DEMO_DB;
  assertDemoDbName(dbName);
  const asOfStr = opts.asOf ?? DEFAULT_AS_OF;
  const asOf = new Date(`${asOfStr}T00:00:00Z`);
  const outDir = opts.outDir ?? 'data/demo';
  const stages: DemoResult['stages'] = [];

  const { db, close } = await connect(dbName);
  try {
    // Fresh start: this is what makes the demo repeatable and stops different seeds from mixing.
    await db.dropDatabase();

    const gen = await timed(
      stages,
      'generate',
      () => {
        const g = generate({
          seed: opts.seed,
          asOf: asOfStr,
          scale: opts.scale,
          defects: parseDefects(opts.defects),
        });
        rmSync(outDir, { recursive: true, force: true });
        writeFiles(outDir, g.files);
        return g;
      },
      (g) => `${g.manifest.clean.reservations} reservations (seed ${opts.seed})`,
    );

    await ensureIndexes(db, { ingestTtlDays: 90 });

    await timed(
      stages,
      'ingest',
      () => ingestDirectory(db, outDir),
      (r) => r.sources.map((s) => `${s.source}=${s.inserted}`).join(' ') + ' inserted',
    );
    await timed(
      stages,
      'normalise',
      () => normalise(db),
      (s) => `${s.written} reservations, ${s.invalid} invalid`,
    );
    await timed(
      stages,
      'metrics',
      () => buildDailyMetrics(db, { asOf }),
      (s) => `${s.written} daily_metrics rows`,
    );
    await timed(
      stages,
      'pickup',
      () =>
        buildPickupSnapshots(db, {
          from: new Date(asOf.getTime() - 29 * DAY_MS),
          to: asOf,
          horizonDays: DEFAULT_HORIZON_DAYS,
        }),
      (s) => `${s.written} snapshot rows`,
    );
    // dq last: it reads everything the earlier stages built.
    const dq = await timed(
      stages,
      'dq',
      () => runDq(db, { asOf }),
      (r) => `${r.length} checks`,
    );

    return {
      dbName,
      stages,
      dq,
      overall: overallStatus(dq.map((r) => r.status)),
      manifest: gen.manifest,
      counts: await countCollections(db),
    };
  } finally {
    await close();
  }
}

async function countCollections(db: Db): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const name of ['reservations', 'daily_metrics', 'pickup_snapshots', 'dq_runs'])
    out[name] = await db.collection(name).estimatedDocumentCount();
  return out;
}
