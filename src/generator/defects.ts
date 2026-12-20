import { rngFor, type Rng } from './rng.js';
import { DAY, HOUR, MINUTE, addDays, dateStr } from './time.js';
import { utcOffsetHours } from './reference.js';
import type { Delivery, Payload, SourceName } from './sources.js';
import type { World } from './world.js';

export const DEFECT_KEYS = [
  'duplicates',
  'outOfOrder',
  'lateCancel',
  'priceMismatch',
  'orphans',
  'missingRef',
  'badRecords',
  'schemaDrift',
  'freshnessGap',
  'timezone',
] as const;
export type DefectKey = (typeof DEFECT_KEYS)[number];

/** Parse the --defects flag: "all", "none" or a comma-separated list. */
export function parseDefects(value: string): Set<DefectKey> {
  if (value === 'all') return new Set(DEFECT_KEYS);
  if (value === 'none') return new Set();
  const keys = value.split(',').map((s) => s.trim());
  const unknown = keys.filter((k) => !(DEFECT_KEYS as readonly string[]).includes(k));
  if (unknown.length)
    throw new Error(`Unknown defect(s): ${unknown.join(', ')}. Valid: ${DEFECT_KEYS.join(', ')}`);
  return new Set(keys as DefectKey[]);
}

export const DEFECT_DESCRIPTIONS: Record<DefectKey, string> = {
  duplicates:
    'extra copies of already-delivered payloads (same batch or redelivered 1-3 days later)',
  outOfOrder: "a reservation's first version is delivered after its later version",
  lateCancel: 'PMS cancellation delivered 2-10 days after the stay ended',
  priceMismatch: 'channel total differs from PMS room total (some within 0.5%, some beyond)',
  orphans:
    'channel bookings with no PMS reservation, and PMS reservations missing from the channel feed',
  missingRef: 'channel bookings without pmsConfirmationNumber',
  badRecords: 'extra corrupted copies: missing fields or wrong types (must be rejected at ingest)',
  schemaDrift:
    'from the history midpoint PMS adds loyaltyTier and renames roomCategoryId to categoryId',
  freshnessGap: 'one source delivers nothing on one day; its records arrive the next day',
  timezone: 'bookings made just after local midnight, which is the previous day in UTC',
};

/** Injection rates. Fractions of the relevant population (reservations, deliveries or groups). */
const RATES = {
  duplicates: 0.02,
  outOfOrder: 0.3, // of eligible reservations (2+ versions, delivered within 5 days)
  lateCancel: 0.25, // of cancellations whose stay ended 12+ days ago
  priceMismatch: 0.09, // of channel bookings; one third land beyond the 0.5% tolerance
  orphanPms: 0.015,
  orphanChannel: 0.015,
  missingRef: 0.06,
  badRecords: 0.006,
  timezone: 0.03,
};

export interface DefectRecord {
  count: number;
  ids: string[];
  details?: Record<string, unknown>;
}
export type DefectManifest = Partial<Record<DefectKey, DefectRecord>>;

export interface Bundle {
  pms: Delivery[];
  channel: Delivery[];
  rates: Delivery[];
}

const record = (ids: string[], details?: Record<string, unknown>): DefectRecord => ({
  count: ids.length,
  ids,
  ...(details ? { details } : {}),
});

function groupBy(deliveries: Delivery[]): Map<string, Delivery[]> {
  const groups = new Map<string, Delivery[]>();
  for (const d of deliveries) {
    const list = groups.get(d.key);
    if (list) list.push(d);
    else groups.set(d.key, [d]);
  }
  return groups;
}

const cloneOf = (d: Delivery, patch: Partial<Delivery>): Delivery => ({
  ...d,
  payload: structuredClone(d.payload),
  ...patch,
});

const idOf = (d: Delivery): string =>
  d.source === 'channel' ? String(d.payload.bookingRef ?? d.key) : d.key;

/**
 * Timezone defect. Changes the truth (not a source): the booking instant moves to shortly after
 * LOCAL midnight, so the local date differs from the UTC date. Both sources stay consistent.
 */
export function applyTimezoneDefect(world: World, rng: Rng): DefectRecord {
  const props = new Map(world.properties.map((p) => [p.id, p]));
  const ids: string[] = [];
  for (const r of world.reservations) {
    if (!rng.chance(RATES.timezone)) continue;
    const p = props.get(r.propertyId);
    if (!p) continue;
    const off = utcOffsetHours(p, r.createdMs);
    if (off <= 0) continue; // UTC+0 (Lisbon in winter): local midnight == UTC midnight, nothing to shift
    const localDayStart = Math.floor((r.createdMs + off * HOUR) / DAY) * DAY;
    const shifted = localDayStart - off * HOUR + rng.int(5, 50) * MINUTE;
    if (shifted >= r.createdMs) continue;
    for (const e of r.extras) if (e.addedMs === r.createdMs) e.addedMs = shifted;
    r.createdMs = shifted;
    ids.push(r.id);
  }
  return record(ids);
}

type Mutator = (p: Payload) => void;
const amountOf = (p: Payload): { amount: unknown } => p.totalPrice as { amount: unknown };

const BAD_PMS: Mutator[] = [
  (p) => void delete p.id,
  (p) => void delete p.propertyId,
  (p) => void delete p.startUtc,
  (p) => void (p.adults = 'two'),
  (p) => void (p.startUtc = 20260510),
  (p) => void ((p.items as { net: unknown }[])[0]!.net = '145.00'),
];
const BAD_CHANNEL: Mutator[] = [
  (p) => void delete p.bookingRef,
  (p) => void delete p.checkIn,
  (p) => void (amountOf(p).amount = String(amountOf(p).amount)),
  (p) => void (p.totalPrice = null),
  (p) => void (p.status = 7),
];
const BAD_RATES: Mutator[] = [
  (p) => void (p.roomsAvailable = null),
  (p) => void (p.publishedRate = String(p.publishedRate)),
  (p) => void delete p.date,
  (p) => void delete p.propertyId,
];
const BAD: Record<SourceName, Mutator[]> = { pms: BAD_PMS, channel: BAD_CHANNEL, rates: BAD_RATES };

function renameKey(p: Payload, from: string, to: string): Payload {
  return Object.fromEntries(Object.entries(p).map(([k, v]) => [k === from ? to : k, v]));
}

/** Total order for delivery: batch day, then in-batch order, then original position. */
function sortDeliveries(list: Delivery[]): Delivery[] {
  return list
    .map((d, i) => ({ d, i }))
    .sort((a, b) =>
      a.d.batchDate < b.d.batchDate
        ? -1
        : a.d.batchDate > b.d.batchDate
          ? 1
          : a.d.order - b.d.order || a.i - b.i,
    )
    .map((x) => x.d);
}

/** Apply the enabled defects to the clean deliveries. Each defect has its own RNG stream. */
export function applyDefects(
  world: World,
  input: Bundle,
  enabled: ReadonlySet<DefectKey>,
): { bundle: Bundle; defects: DefectManifest } {
  const on = (k: DefectKey): boolean => enabled.has(k);
  const defects: DefectManifest = {};
  const byId = new Map(world.reservations.map((r) => [r.id, r]));
  let { pms, channel, rates } = input;

  // 1. Late cancellations: the PMS tells us days after the stay is over.
  if (on('lateCancel')) {
    const rng = rngFor(world.seed, 'defect:lateCancel');
    const ids: string[] = [];
    for (const d of pms) {
      const r = byId.get(d.key);
      if (!r || d.payload.state !== 'Canceled' || r.checkOutMs > world.asOfMs - 12 * DAY) continue;
      if (!rng.chance(RATES.lateCancel)) continue;
      d.batchDate = dateStr(Math.min(world.asOfMs, r.checkOutMs + rng.int(2, 10) * DAY));
      ids.push(r.id);
    }
    defects.lateCancel = record(ids);
  }

  // 2. Out-of-order: the first version arrives after the second (same batch, later position).
  if (on('outOfOrder')) {
    const rng = rngFor(world.seed, 'defect:outOfOrder');
    const ids: string[] = [];
    for (const [id, ds] of groupBy(pms)) {
      const [first, second] = ds;
      if (!first || !second) continue;
      if (second.batchDate > addDays(first.batchDate, 5)) continue;
      if (!rng.chance(RATES.outOfOrder)) continue;
      first.batchDate = second.batchDate;
      first.order = second.order + 1;
      ids.push(id);
    }
    defects.outOfOrder = record(ids);
  }

  // 3. Price mismatches: scale the channel total for every event of a booking.
  if (on('priceMismatch')) {
    const rng = rngFor(world.seed, 'defect:priceMismatch');
    const ids: string[] = [];
    const beyond: string[] = [];
    for (const ds of groupBy(channel).values()) {
      if (!rng.chance(RATES.priceMismatch)) continue;
      const isBeyond = rng.chance(1 / 3);
      const magnitude = isBeyond ? rng.float(0.01, 0.08) : rng.float(0.001, 0.0045);
      const factor = 1 + (rng.chance(0.5) ? 1 : -1) * magnitude;
      for (const d of ds) {
        const tp = d.payload.totalPrice as { amount: number };
        tp.amount = Math.round(tp.amount * factor * 100) / 100;
      }
      const ref = idOf(ds[0] as Delivery);
      ids.push(ref);
      if (isBeyond) beyond.push(ref);
    }
    defects.priceMismatch = record(ids, { beyondTolerance: beyond, tolerancePct: 0.5 });
  }

  // 4. Missing pmsConfirmationNumber on the channel side.
  if (on('missingRef')) {
    const rng = rngFor(world.seed, 'defect:missingRef');
    const ids: string[] = [];
    for (const ds of groupBy(channel).values()) {
      if (!rng.chance(RATES.missingRef)) continue;
      for (const d of ds) delete d.payload.pmsConfirmationNumber;
      ids.push(idOf(ds[0] as Delivery));
    }
    defects.missingRef = record(ids);
  }

  // 5. Orphans in both directions.
  if (on('orphans')) {
    const rng = rngFor(world.seed, 'defect:orphans');
    const groups = [...groupBy(channel)];
    const channelOnly: string[] = [];
    const extra: Delivery[] = [];
    const count = groups.length ? Math.round(groups.length * RATES.orphanChannel) : 0;
    for (let i = 0; i < count; i++) {
      const source = (groups[rng.int(0, groups.length - 1)]?.[1] ?? [])[0];
      if (!source) continue;
      const payload = structuredClone(source.payload);
      const prefix = String(payload.bookingRef).split('-')[0];
      payload.bookingRef = `${prefix}-${80_000_000 + i}`;
      payload.status = 'booked';
      payload.modifiedAt = payload.bookedAt;
      const tp = payload.totalPrice as { amount: number };
      tp.amount = Math.round(tp.amount * 1.35 * 100) / 100; // far from any real PMS total, so no fallback match
      if (rng.chance(0.5)) delete payload.pmsConfirmationNumber;
      else payload.pmsConfirmationNumber = `0000-${10 + i}`;
      extra.push({ ...source, key: `orphan_${i}`, payload });
      channelOnly.push(String(payload.bookingRef));
    }
    const drop = new Set<string>();
    for (const [key] of groups) if (rng.chance(RATES.orphanPms)) drop.add(key);
    channel = [...channel.filter((d) => !drop.has(d.key)), ...extra];
    const pmsOnly = [...drop];
    defects.orphans = record([...channelOnly, ...pmsOnly], { channelOnly, pmsOnly });
  }

  // 6. Duplicate deliveries.
  if (on('duplicates')) {
    const rng = rngFor(world.seed, 'defect:duplicates');
    const ids: string[] = [];
    const dup = (list: Delivery[], rate: number): Delivery[] => {
      const copies: Delivery[] = [];
      for (const d of list) {
        if (!rng.chance(rate)) continue;
        const later = addDays(d.batchDate, rng.int(1, 3));
        const redeliver = rng.chance(0.5) && later <= world.asOfDate;
        copies.push(cloneOf(d, redeliver ? { batchDate: later } : { order: d.order + 0.5 }));
        ids.push(idOf(d));
      }
      return [...list, ...copies];
    };
    pms = dup(pms, RATES.duplicates);
    channel = dup(channel, RATES.duplicates);
    rates = dup(rates, RATES.duplicates / 4);
    defects.duplicates = record(ids);
  }

  // 7. Corrupted extra copies (the clean original is still delivered, so truth stays recoverable).
  if (on('badRecords')) {
    const rng = rngFor(world.seed, 'defect:badRecords');
    const ids: string[] = [];
    const corrupt = (list: Delivery[]): Delivery[] => {
      const copies: Delivery[] = [];
      for (const d of list) {
        if (!rng.chance(RATES.badRecords)) continue;
        const copy = cloneOf(d, { order: d.order + 0.25 });
        rng.pick(BAD[d.source])(copy.payload);
        copies.push(copy);
        ids.push(idOf(d));
      }
      return [...list, ...copies];
    };
    pms = corrupt(pms);
    channel = corrupt(channel);
    rates = corrupt(rates);
    defects.badRecords = record(ids);
  }

  // 8. Schema drift in the PMS from the history midpoint.
  if (on('schemaDrift')) {
    const driftDate = dateStr(
      world.startMs + Math.floor((world.asOfMs - world.startMs) / 2 / DAY) * DAY,
    );
    let affected = 0;
    pms = pms.map((d) => {
      if (d.batchDate < driftDate) return d;
      affected++;
      const tier = byId.get(d.key)?.loyaltyTier ?? 'none';
      return {
        ...d,
        payload: { ...renameKey(d.payload, 'roomCategoryId', 'categoryId'), loyaltyTier: tier },
      };
    });
    defects.schemaDrift = {
      count: affected,
      ids: [],
      details: {
        driftDate,
        newField: 'loyaltyTier',
        renamed: { from: 'roomCategoryId', to: 'categoryId' },
      },
    };
  }

  // 9. Freshness gap: one source skips one day; its records are delivered the next day.
  if (on('freshnessGap')) {
    const rng = rngFor(world.seed, 'defect:freshnessGap');
    const source = rng.pick<SourceName>(['pms', 'channel', 'rates']);
    const gapDate = addDays(world.asOfDate, -rng.int(10, 60));
    const next = addDays(gapDate, 1);
    let moved = 0;
    const shift = (list: Delivery[]): void => {
      for (const d of list) {
        if (d.batchDate === gapDate) {
          d.batchDate = next;
          moved++;
        }
      }
    };
    shift(source === 'pms' ? pms : source === 'channel' ? channel : rates);
    defects.freshnessGap = {
      count: 1,
      ids: [gapDate],
      details: { source, gapDate, movedDeliveries: moved },
    };
  }

  return {
    bundle: {
      pms: sortDeliveries(pms),
      channel: sortDeliveries(channel),
      rates: sortDeliveries(rates),
    },
    defects,
  };
}
