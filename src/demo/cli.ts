import { parseArgs } from 'node:util';
import { z } from 'zod';
import { logger } from '../logger.js';
import { DEMO_DB, runDemo } from './demo.js';

const Args = z.object({
  seed: z.coerce.number().int().nonnegative().default(42),
  scale: z.enum(['default', 'small']).default('default'),
  defects: z.string().default('all'),
});

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { seed: { type: 'string' }, scale: { type: 'string' }, defects: { type: 'string' } },
  });
  const args = Args.parse(values);
  console.log(
    `\nDEMO: dropping and rebuilding database "${DEMO_DB}" (your MONGO_DB is not touched)`,
  );
  const t0 = Date.now();
  const r = await runDemo(args);

  console.log('\nstage      time     result');
  for (const s of r.stages)
    console.log(`${s.stage.padEnd(10)}${(s.ms / 1000).toFixed(1).padStart(5)} s   ${s.detail}`);
  console.log(`total     ${((Date.now() - t0) / 1000).toFixed(1).padStart(5)} s`);

  console.log('\nData quality:');
  for (const c of r.dq) console.log(`  ${c.status.toUpperCase().padEnd(5)} ${c.check}`);
  console.log(`  Overall: ${r.overall}  (defects: ${args.defects})`);

  console.log('\nTry it:');
  console.log(`  MONGO_DB=${DEMO_DB} npm run serve`);
  console.log(
    '  curl -H "x-api-key: change-me" "localhost:3000/metrics/daily?propertyId=prop_bcn_01&from=2026-11-01&to=2026-11-07"',
  );
  console.log('  curl -H "x-api-key: change-me" localhost:3000/dq/status');
  console.log('  Metabase: see docs/metabase.md\n');
}

main().catch((err: unknown) => {
  logger.error({ err }, 'demo failed');
  process.exitCode = 1;
});
