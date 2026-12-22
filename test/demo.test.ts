import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { connect } from '../src/db.js';
import { assertDemoDbName, runDemo } from '../src/demo/demo.js';

const DB = `hotel_hub_demo_test_${process.pid}`;
const outDir = join(mkdtempSync(join(tmpdir(), 'demo-')), 'data');

afterAll(async () => {
  const { db, close } = await connect(DB);
  await db.dropDatabase();
  await close();
});

describe('demo', () => {
  it('only allows dropping databases named hotel_hub_demo*', () => {
    expect(() => assertDemoDbName('hotel_hub')).toThrow(/Refusing/);
    expect(() => assertDemoDbName('admin')).toThrow(/Refusing/);
    expect(() => assertDemoDbName('hotel_hub_demo')).not.toThrow();
    expect(() => assertDemoDbName('hotel_hub_demo_x1')).not.toThrow();
  });

  it('refuses a non-demo database before touching anything', async () => {
    await expect(
      runDemo({ seed: 1, scale: 'small', defects: 'none', dbName: 'hotel_hub' }),
    ).rejects.toThrow(/Refusing/);
  });

  it('runs every stage, is repeatable, and is clean with defects off', async () => {
    const opts = { seed: 42, scale: 'default', defects: 'none', dbName: DB, outDir } as const;
    const a = await runDemo(opts);
    expect(a.stages.map((s) => s.stage)).toEqual([
      'generate',
      'ingest',
      'normalise',
      'metrics',
      'pickup',
      'dq',
    ]);
    expect(a.counts.reservations).toBeGreaterThan(0);
    expect(a.counts.daily_metrics).toBeGreaterThan(0);
    expect(a.counts.pickup_snapshots).toBeGreaterThan(0);
    expect(a.dq).toHaveLength(8);
    expect(a.overall).toBe('pass');

    // Default scale on purpose: at small scale some DQ checks warn even without defects (see dq.test.ts).
    // Second run drops and rebuilds: same result, nothing doubled.
    const b = await runDemo(opts);
    expect(b.counts).toEqual(a.counts);
  }, 120_000);
});
