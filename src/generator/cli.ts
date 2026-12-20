import { parseArgs } from 'node:util';
import { z } from 'zod';
import { logger } from '../logger.js';
import { DEFECT_DESCRIPTIONS, DEFECT_KEYS, parseDefects } from './defects.js';
import { DEFAULT_AS_OF, generate, sha256, writeFiles } from './index.js';

const Args = z.object({
  seed: z.coerce.number().int().nonnegative().default(42),
  scale: z.enum(['default', 'small']).default('default'),
  'as-of': z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')
    .default(DEFAULT_AS_OF),
  defects: z.string().default('all'),
  out: z.string().optional(),
});

function main(): void {
  const { values } = parseArgs({
    options: {
      seed: { type: 'string' },
      scale: { type: 'string' },
      'as-of': { type: 'string' },
      defects: { type: 'string' },
      out: { type: 'string' },
    },
  });
  const args = Args.parse(values);
  const defects = parseDefects(args.defects);
  const out = args.out ?? `data/seed-${args.seed}`;

  const started = Date.now();
  const { files, manifest } = generate({
    seed: args.seed,
    asOf: args['as-of'],
    scale: args.scale,
    defects,
  });
  writeFiles(out, files);

  const log = logger.child({ command: 'generate', seed: args.seed });
  log.info({ out, ms: Date.now() - started, deliveries: manifest.deliveries }, 'generated');

  console.log(`\nGenerated seed=${args.seed} scale=${args.scale} as-of=${args['as-of']} -> ${out}`);
  console.log(`Window: ${manifest.window.historyStart} .. ${manifest.window.futureEnd}`);
  console.log(
    `Clean world: ${manifest.clean.reservations} reservations ` +
      `(${manifest.clean.cancelled} cancelled, ${manifest.clean.channelBookings} via channel feed)`,
  );
  console.log('\nFiles:');
  for (const [name, content] of Object.entries(files)) {
    console.log(
      `  ${name.padEnd(26)} ${String(Buffer.byteLength(content)).padStart(10)} bytes  sha256 ${sha256(content).slice(0, 12)}`,
    );
  }
  console.log(
    `\nDeliveries: pms=${manifest.deliveries.pms} channel=${manifest.deliveries.channel} rates=${manifest.deliveries.rates}`,
  );
  console.log('\nInjected defects:');
  for (const key of DEFECT_KEYS) {
    const rec = manifest.defects[key];
    const status = manifest.enabledDefects.includes(key)
      ? String(rec?.count ?? 0).padStart(6)
      : '   off';
    console.log(`  ${key.padEnd(14)} ${status}  ${DEFECT_DESCRIPTIONS[key]}`);
  }
  console.log('');
}

main();
