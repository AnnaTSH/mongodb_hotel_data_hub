import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Db } from 'mongodb';
import type { Reservation } from '../src/normalise/canonical.js';
import { ensureIndexes } from '../src/db/indexes.js';
import { readPickup } from '../src/pickup/pickup.js';
import { buildPickupSnapshots } from '../src/pickup/snapshots.js';
import type { PickupSnapshot } from '../src/pickup/types.js';
import { useTestDb } from './helpers.js';

/**
 * Hand-computed fixture. One property, horizon 7 days, snapshots 04-01, 04-02, 04-03.
 * "On the books at the end of S" = bookedAt <= end of S and not cancelled on or before S
 * (cancel time = updatedAt of a cancelled reservation, D22).
 *
 *   A confirmed  booked 04-01          nights 04-05, 04-06 @ 10000
 *   B confirmed  booked 04-02          night  04-05        @ 12000
 *   C cancelled  booked 04-01, cancelled 04-03 08:00, nights 04-05, 04-06 @ 9000
 *   D processed  booked 04-03          night  04-06        @ 11000
 *   E cancelled  booked 04-02 09:00, cancelled 04-02 18:00 (same day), night 04-05 @ 7000
 *
 * snapshot  stay 04-05          stay 04-06          other stay dates in horizon
 * 04-01     2 rooms  19000      2 rooms  19000      0 rooms (A, C only)   [04-01..04-07]
 * 04-02     3 rooms  31000      2 rooms  19000      0 rooms               [04-02..04-08]  (E never counts)
 * 04-03     2 rooms  22000      2 rooms  21000      0 rooms               [04-03..04-09]  (C gone, D in)
 *
 * Pickup as of 04-03, stay 04-05:  N=1 -> -1 rooms, -9000   N=2 -> 0 rooms, +3000
 * Pickup as of 04-03, stay 04-06:  N=1 -> 0 rooms, +2000    N=2 -> 0 rooms, +2000
 * Pickup as of 04-03, stay 04-09:  baseline 04-02 has no row (beyond its horizon) -> null
 * Pickup as of 04-03, N=5: no snapshot on 03-29 -> null everywhere
 */
const day = (s: string): Date => new Date(`${s}T00:00:00Z`);
const at = (s: string): Date => new Date(s); // full timestamp, e.g. '2026-04-03T08:00:00Z'

function res(
  id: string,
  status: Reservation['status'],
  bookedAt: Date,
  updatedAt: Date,
  nights: [string, number][],
): Reservation {
  const first = nights[0]?.[0] ?? '2026-04-05';
  return {
    _id: id,
    propertyId: 'prop_t',
    keys: { pms: id },
    status,
    channel: 'direct',
    bookedAt,
    checkIn: day(first),
    checkOut: day('2026-04-07'),
    nights: nights.length,
    leadTimeDays: 4,
    roomCategory: 'standard',
    guests: { adults: 2, children: 0 },
    revenue: {
      currency: 'EUR',
      roomNet: nights.reduce((a, [, n]) => a + n, 0),
      extrasNet: 0,
      tax: 0,
    },
    nightly: nights.map(([d, net]) => ({ date: day(d), net })),
    lineage: { pmsBatchId: 'b', channelBatchId: null, schemaVersion: 2, matchedBy: null },
    dq: { channelPriceDiffPct: null, flags: [] },
    updatedAt,
  };
}

const FIXTURE = [
  res('A', 'confirmed', at('2026-04-01T10:00:00Z'), at('2026-04-01T10:00:00Z'), [
    ['2026-04-05', 10000],
    ['2026-04-06', 10000],
  ]),
  res('B', 'confirmed', at('2026-04-02T12:00:00Z'), at('2026-04-02T12:00:00Z'), [
    ['2026-04-05', 12000],
  ]),
  res('C', 'cancelled', at('2026-04-01T15:00:00Z'), at('2026-04-03T08:00:00Z'), [
    ['2026-04-05', 9000],
    ['2026-04-06', 9000],
  ]),
  res('D', 'processed', at('2026-04-03T09:00:00Z'), at('2026-04-03T09:00:00Z'), [
    ['2026-04-06', 11000],
  ]),
  res('E', 'cancelled', at('2026-04-02T09:00:00Z'), at('2026-04-02T18:00:00Z'), [
    ['2026-04-05', 7000],
  ]),
];

const OPTS = { from: day('2026-04-01'), to: day('2026-04-03'), horizonDays: 7 };

async function seedFixture(db: Db): Promise<void> {
  await ensureIndexes(db, { ingestTtlDays: 90 });
  await db.collection('properties').insertOne({ _id: 'prop_t' as never, currency: 'EUR' });
  await db.collection('reservations').insertMany(FIXTURE as never[]);
}

async function snapshotHash(db: Db): Promise<string> {
  const docs = await db.collection('pickup_snapshots').find().sort({ _id: 1 }).toArray();
  return createHash('sha256').update(JSON.stringify(docs)).digest('hex');
}

describe('pickup_snapshots (hand-computed fixture)', () => {
  const t = useTestDb();
  let rows: PickupSnapshot[];

  const find = (snap: string, stay: string): PickupSnapshot | undefined =>
    rows.find(
      (r) =>
        r.snapshotDate.getTime() === day(snap).getTime() &&
        r.stayDate.getTime() === day(stay).getTime(),
    );

  beforeAll(async () => {
    const db = t.db();
    await seedFixture(db);
    await buildPickupSnapshots(db, OPTS);
    rows = await db.collection<PickupSnapshot>('pickup_snapshots').find().toArray();
  });

  it('writes horizonDays rows per snapshot day, zero rows included', () => {
    expect(rows).toHaveLength(3 * 7);
    expect(find('2026-04-01', '2026-04-07')).toMatchObject({ roomsOnBooks: 0, revenueOnBooks: 0 });
  });

  it('each snapshot covers [snapshotDate, snapshotDate + horizon)', () => {
    expect(find('2026-04-01', '2026-04-01')?.daysOut).toBe(0);
    expect(find('2026-04-01', '2026-04-07')?.daysOut).toBe(6);
    expect(find('2026-04-01', '2026-04-08')).toBeUndefined();
    expect(find('2026-04-03', '2026-04-09')?.daysOut).toBe(6);
    expect(find('2026-04-03', '2026-04-02')).toBeUndefined();
  });

  it('counts only bookings made on or before the snapshot day', () => {
    expect(find('2026-04-01', '2026-04-05')).toMatchObject({
      roomsOnBooks: 2,
      revenueOnBooks: 19000,
    });
    expect(find('2026-04-02', '2026-04-05')).toMatchObject({
      roomsOnBooks: 3,
      revenueOnBooks: 31000,
    });
  });

  it('drops a reservation from the snapshot day it was cancelled on', () => {
    expect(find('2026-04-03', '2026-04-05')).toMatchObject({
      roomsOnBooks: 2,
      revenueOnBooks: 22000,
    });
    expect(find('2026-04-03', '2026-04-06')).toMatchObject({
      roomsOnBooks: 2,
      revenueOnBooks: 21000,
    });
  });

  it('never counts a booking that was made and cancelled on the same day', () => {
    // E (7000) would show up in 04-02 stay 04-05 if cancellation on the same day were ignored.
    expect(find('2026-04-02', '2026-04-05')?.revenueOnBooks).toBe(31000);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const db = t.db();
    const before = await snapshotHash(db);
    await buildPickupSnapshots(db, OPTS);
    expect(await snapshotHash(db)).toBe(before);
    expect(await db.collection('pickup_snapshots').countDocuments()).toBe(21);
  });
});

describe('readPickup (hand-computed fixture)', () => {
  const t = useTestDb();
  const base = { propertyId: 'prop_t', from: day('2026-04-05'), to: day('2026-04-09') };

  beforeAll(async () => {
    const db = t.db();
    await seedFixture(db);
    await buildPickupSnapshots(db, OPTS);
  });

  async function pickup(days: number, stay: string) {
    const rows = await readPickup(t.db(), { ...base, snapshotDate: day('2026-04-03'), days });
    return rows.find((r) => r.stayDate.getTime() === day(stay).getTime());
  }

  it('pickup(1) is today minus yesterday, rooms and revenue', async () => {
    expect(await pickup(1, '2026-04-05')).toMatchObject({
      roomsOnBooks: 2,
      revenueOnBooks: 22000,
      pickupRooms: -1,
      pickupRevenue: -9000,
    });
    expect(await pickup(1, '2026-04-06')).toMatchObject({ pickupRooms: 0, pickupRevenue: 2000 });
  });

  it('pickup(2) compares with the snapshot two days earlier', async () => {
    expect(await pickup(2, '2026-04-05')).toMatchObject({ pickupRooms: 0, pickupRevenue: 3000 });
    expect(await pickup(2, '2026-04-06')).toMatchObject({ pickupRooms: 0, pickupRevenue: 2000 });
  });

  it('is null (not 0) when the baseline had no row for that stay date', async () => {
    expect(await pickup(1, '2026-04-09')).toMatchObject({
      roomsOnBooks: 0,
      pickupRooms: null,
      pickupRevenue: null,
    });
  });

  it('is null when the baseline snapshot date does not exist', async () => {
    expect((await pickup(5, '2026-04-05'))?.pickupRooms).toBeNull();
  });
});

describe('pickup_snapshots (edge cases)', () => {
  const t = useTestDb();

  it('writes zero rows for a property with no reservations at all', async () => {
    const db = t.db();
    await seedFixture(db);
    await db.collection('properties').insertOne({ _id: 'prop_empty' as never, currency: 'EUR' });
    await buildPickupSnapshots(db, OPTS);
    const empty = await db
      .collection('pickup_snapshots')
      .find({ propertyId: 'prop_empty' })
      .toArray();
    expect(empty).toHaveLength(3 * 7);
    expect(empty.every((r) => r.roomsOnBooks === 0 && r.revenueOnBooks === 0)).toBe(true);
  });

  it('removes rows beyond the horizon when it shrinks, and stays idempotent', async () => {
    const db = t.db();
    await buildPickupSnapshots(db, { ...OPTS, horizonDays: 3 });
    const rows = await db.collection('pickup_snapshots').find({ propertyId: 'prop_t' }).toArray();
    expect(rows).toHaveLength(3 * 3);
    expect(rows.every((r) => r.daysOut >= 0 && r.daysOut < 3)).toBe(true);
  });

  it('a stay that began before the snapshot only counts its remaining nights', async () => {
    const db = t.db();
    // A's nights are 04-05 and 04-06; the snapshot of 04-06 sees only the night of 04-06.
    await buildPickupSnapshots(db, {
      from: day('2026-04-06'),
      to: day('2026-04-06'),
      horizonDays: 2,
    });
    const first = await db.collection('pickup_snapshots').findOne({
      propertyId: 'prop_t',
      snapshotDate: day('2026-04-06'),
      stayDate: day('2026-04-06'),
    });
    // A (10000) and D (11000) are on the books; C was cancelled on 04-03.
    expect(first).toMatchObject({ roomsOnBooks: 2, revenueOnBooks: 21000 });
  });
});
