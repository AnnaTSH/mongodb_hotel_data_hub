import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rngFor } from './rng.js';
import {
  DEFECT_KEYS,
  applyDefects,
  applyTimezoneDefect,
  type DefectKey,
  type DefectManifest,
} from './defects.js';
import { buildChannel, buildPms, buildRates, type Delivery } from './sources.js';
import { buildWorld, type ScaleName, type World } from './world.js';
import { CHANNELS } from './reference.js';

export const DEFAULT_AS_OF = '2026-12-20';

export interface GenerateOptions {
  seed: number;
  asOf: string;
  scale: ScaleName;
  defects: ReadonlySet<DefectKey>;
}

export interface Manifest {
  seed: number;
  asOf: string;
  scale: ScaleName;
  enabledDefects: DefectKey[];
  window: { historyStart: string; futureEnd: string };
  clean: { reservations: number; cancelled: number; channelBookings: number; rateRecords: number };
  deliveries: { pms: number; channel: number; rates: number };
  defects: DefectManifest;
}

export interface GenerateResult {
  /** File name -> exact file content. Pure data: nothing is written here. */
  files: Record<string, string>;
  manifest: Manifest;
  world: World;
}

const ndjson = (ds: Delivery[]): string =>
  ds.map((d) => JSON.stringify({ batchDate: d.batchDate, payload: d.payload })).join('\n') + '\n';

/** Generate everything in memory. Same options -> byte-identical `files`. */
export function generate(opts: GenerateOptions): GenerateResult {
  const world = buildWorld({ seed: opts.seed, asOf: opts.asOf, scale: opts.scale });
  const defects: DefectManifest = {};

  // The timezone defect edits the truth, so it runs before the sources are derived.
  if (opts.defects.has('timezone')) {
    defects.timezone = applyTimezoneDefect(world, rngFor(opts.seed, 'defect:timezone'));
  }

  const clean = { pms: buildPms(world), channel: buildChannel(world), rates: buildRates(world) };
  const injected = applyDefects(world, clean, opts.defects);
  Object.assign(defects, injected.defects);
  const { pms, channel, rates } = injected.bundle;

  const manifest: Manifest = {
    seed: opts.seed,
    asOf: opts.asOf,
    scale: opts.scale,
    enabledDefects: DEFECT_KEYS.filter((k) => opts.defects.has(k)),
    window: {
      historyStart: world.startDate,
      futureEnd: new Date(world.endMs).toISOString().slice(0, 10),
    },
    clean: {
      reservations: world.reservations.length,
      cancelled: world.reservations.filter((r) => r.cancelledMs !== null).length,
      channelBookings: world.reservations.filter((r) => r.channelRef !== null).length,
      rateRecords: clean.rates.length,
    },
    deliveries: { pms: pms.length, channel: channel.length, rates: rates.length },
    defects,
  };

  const reference = {
    properties: world.properties.map(
      ({ id, code, name, city, currency, utcOffsetWinter, utcOffsetSummer }) => ({
        _id: id,
        code,
        name,
        city,
        currency,
        utcOffsetWinter,
        utcOffsetSummer,
      }),
    ),
    roomCategories: world.roomCategories,
    channels: CHANNELS.map(({ key, pmsName, commissionPct }) => ({ key, pmsName, commissionPct })),
  };

  return {
    files: {
      'reference.json': JSON.stringify(reference, null, 2) + '\n',
      'pms_reservations.ndjson': ndjson(pms),
      'channel_bookings.ndjson': ndjson(channel),
      'rates.ndjson': ndjson(rates),
      'defects.json': JSON.stringify(manifest, null, 2) + '\n',
    },
    manifest,
    world,
  };
}

export const sha256 = (content: string): string =>
  createHash('sha256').update(content).digest('hex');

/** Write generated files into `dir` (overwrites files of the same name; idempotent). */
export function writeFiles(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
}
