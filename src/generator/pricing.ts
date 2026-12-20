import { hashSeed } from './rng.js';
import { DAY, dateStr } from './time.js';
import { CATEGORIES, type CategoryKey, type PropertyDef } from './reference.js';

/** Smooth yearly cycle in [-1, 1], peaking in July. */
function season(ms: number): number {
  const d = new Date(ms);
  const doy = Math.floor((ms - Date.UTC(d.getUTCFullYear(), 0, 0)) / DAY);
  return Math.sin((2 * Math.PI * (doy - 110)) / 365);
}

const isWeekend = (ms: number): boolean => [5, 6].includes(new Date(ms).getUTCDay());

/** Target occupancy for a stay date: seasonal, with a Friday/Saturday bump. */
export function occupancyTarget(ms: number): number {
  const occ = 0.66 + 0.16 * season(ms) + (isWeekend(ms) ? 0.08 : 0);
  return Math.min(0.92, Math.max(0.3, occ));
}

/** Deterministic pseudo-noise in [-1, 1] derived from a string (no RNG state involved). */
function noise(seed: number, key: string): number {
  return (hashSeed(`${seed}|${key}`) % 2001) / 1000 - 1;
}

/** Published (net) rate in EUR for a property/category/night. Pure function of its inputs. */
export function publishedRate(seed: number, p: PropertyDef, cat: CategoryKey, ms: number): number {
  const base = CATEGORIES.find((c) => c.key === cat)?.baseRate ?? 100;
  const raw =
    base *
    p.rateFactor *
    (1 + 0.22 * season(ms)) *
    (isWeekend(ms) ? 1.1 : 1) *
    (1 + 0.03 * noise(seed, `${p.id}|${cat}|${dateStr(ms)}`));
  return Math.round(raw * 2) / 2;
}

/** Comp-set average rate: the published rate +/- up to 8%. */
export function compSetRate(seed: number, p: PropertyDef, cat: CategoryKey, ms: number): number {
  const raw =
    publishedRate(seed, p, cat, ms) *
    (1 + 0.08 * noise(seed, `comp|${p.id}|${cat}|${dateStr(ms)}`));
  return Math.round(raw * 10) / 10;
}
