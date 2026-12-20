import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Rng, rngFor } from '../src/generator/rng.js';
import { DEFECT_KEYS, parseDefects, type DefectKey } from '../src/generator/defects.js';
import { DEFAULT_AS_OF, generate, sha256, writeFiles } from '../src/generator/index.js';
import { inventory } from '../src/generator/world.js';
import { PROPERTIES, CATEGORIES } from '../src/generator/reference.js';

const base = { asOf: DEFAULT_AS_OF, scale: 'small' as const };
const all = new Set<DefectKey>(DEFECT_KEYS);
const none = new Set<DefectKey>();
const hashes = (files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha256(v)]));
const lines = (s: string) =>
  s
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { batchDate: string; payload: Record<string, unknown> });

describe('rng', () => {
  it('is reproducible and streams are independent', () => {
    const a = new Rng(1);
    const b = new Rng(1);
    expect([a.next(), a.next()]).toEqual([b.next(), b.next()]);
    expect(rngFor(1, 'x').next()).not.toBe(rngFor(1, 'y').next());
  });
});

describe('generate: determinism', () => {
  it('same seed -> identical bytes; different seed -> different bytes', () => {
    const a = generate({ ...base, seed: 7, defects: all });
    const b = generate({ ...base, seed: 7, defects: all });
    const c = generate({ ...base, seed: 8, defects: all });
    expect(hashes(a.files)).toEqual(hashes(b.files));
    expect(hashes(a.files)['pms_reservations.ndjson']).not.toBe(
      hashes(c.files)['pms_reservations.ndjson'],
    );
  });

  it('turning a defect on does not change the clean reservations', () => {
    const clean = generate({ ...base, seed: 7, defects: none });
    const dirty = generate({
      ...base,
      seed: 7,
      defects: new Set<DefectKey>(['duplicates', 'badRecords']),
    });
    expect(clean.world.reservations.map((r) => r.id)).toEqual(
      dirty.world.reservations.map((r) => r.id),
    );
  });

  it('writes the expected files to disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gen-'));
    try {
      const { files } = generate({ ...base, seed: 7, defects: all });
      writeFiles(dir, files);
      for (const name of Object.keys(files))
        expect(readFileSync(join(dir, name), 'utf8')).toBe(files[name]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('generate: defects ON', () => {
  const { manifest } = generate({ ...base, seed: 42, defects: all });
  it.each(DEFECT_KEYS)('injects %s', (key) => {
    expect(manifest.defects[key]?.count ?? 0).toBeGreaterThan(0);
  });
});

describe('generate: defects OFF is perfectly clean', () => {
  const { files, manifest, world } = generate({ ...base, seed: 42, defects: none });
  const pms = lines(files['pms_reservations.ndjson'] ?? '');
  const channel = lines(files['channel_bookings.ndjson'] ?? '');

  it('reports no defects', () => {
    expect(manifest.enabledDefects).toEqual([]);
    expect(manifest.defects).toEqual({});
  });

  it('has no duplicate payloads', () => {
    for (const ds of [pms, channel]) {
      const seen = new Set(ds.map((d) => JSON.stringify(d)));
      expect(seen.size).toBe(ds.length);
    }
  });

  it('every PMS payload has the required fields with the right types', () => {
    for (const { payload: p } of pms) {
      expect(typeof p.id).toBe('string');
      expect(typeof p.propertyId).toBe('string');
      expect(typeof p.adults).toBe('number');
      expect(p).toHaveProperty('roomCategoryId'); // no drift
      expect(p).not.toHaveProperty('loyaltyTier');
    }
  });

  it('every channel booking links to its PMS reservation and totals match to the cent', () => {
    const byNumber = new Map(world.reservations.map((r) => [r.number, r]));
    for (const { payload: p } of channel) {
      const r = byNumber.get(String(p.pmsConfirmationNumber));
      expect(r).toBeDefined();
      const gross = (r?.nights ?? []).reduce((s, n) => s + n.net + n.tax, 0);
      expect(Math.round((p.totalPrice as { amount: number }).amount * 100)).toBe(gross);
    }
  });

  it('never sells more rooms than the inventory', () => {
    const usage = new Map<string, number>();
    for (const r of world.reservations) {
      if (r.cancelledMs !== null) continue;
      for (const n of r.nights) {
        const key = `${r.propertyId}|${r.categoryKey}|${n.date}`;
        usage.set(key, (usage.get(key) ?? 0) + 1);
      }
    }
    for (const [key, used] of usage) {
      const [propId, cat] = key.split('|');
      const p = PROPERTIES.find((x) => x.id === propId);
      const c = CATEGORIES.find((x) => x.key === cat);
      expect(p && c).toBeTruthy();
      if (p && c) expect(used).toBeLessThanOrEqual(inventory(p, c.key, 'small'));
    }
  });

  it('keeps money as integer cents and uses UTC midnight stay dates', () => {
    for (const { payload: p } of pms) {
      for (const item of p.items as { net: number; tax: number }[]) {
        expect(Number.isInteger(item.net) && Number.isInteger(item.tax)).toBe(true);
      }
      expect(String(p.startUtc)).toMatch(/T00:00:00Z$/);
    }
  });
});

describe('cli helpers', () => {
  it('parses --defects', () => {
    expect(parseDefects('all').size).toBe(DEFECT_KEYS.length);
    expect(parseDefects('none').size).toBe(0);
    expect([...parseDefects('duplicates,timezone')]).toEqual(['duplicates', 'timezone']);
    expect(() => parseDefects('nope')).toThrow(/Unknown defect/);
  });
});
