import { beforeAll, describe, expect, it } from 'vitest';
import type { Db } from 'mongodb';
import type { Reservation } from '../src/normalise/canonical.js';
import { ensureIndexes } from '../src/db/indexes.js';
import { channelMix, reservationBreakdowns } from '../src/metrics/breakdowns.js';
import { buildDailyMetrics } from '../src/metrics/dailyMetrics.js';
import type { DailyMetric } from '../src/metrics/types.js';
import { useTestDb } from './helpers.js';

/**
 * Hand-computed fixture. One property, inventory 10 rooms (two categories: 6 + 4, so the
 * $lookup + sum is exercised). Stay dates are far before asOf, so nothing is maturing.
 *
 *   R1 direct       processed  05-10, 05-11, 05-12 @ 10000
 *   R2 booking_com  confirmed  05-10, 05-11       @ 15000
 *   R3 booking_com  cancelled  05-10              @ 99999   (must be ignored)
 *   R4 expedia      started    05-11              @ 20000
 *
 * day    channel      sold  net     occ   adr    revpar
 * 05-10  all          2     25000   0.2   12500  2500
 * 05-10  direct       1     10000   0.1   10000  1000
 * 05-10  booking_com  1     15000   0.1   15000  1500
 * 05-11  all          3     45000   0.3   15000  4500
 * 05-11  direct/bcom/expedia: 1 each, net 10000/15000/20000
 * 05-12  all          1     10000   0.1   10000  1000
 * 05-12  direct       1     10000   0.1   10000  1000
 */
const day = (s: string): Date => new Date(`${s}T00:00:00Z`);

function res(
  id: string,
  channel: Reservation['channel'],
  status: Reservation['status'],
  nights: [string, number][],
): Reservation {
  const first = nights[0]?.[0] ?? '2026-05-10';
  return {
    _id: id,
    propertyId: 'prop_t',
    keys: { pms: id },
    status,
    channel,
    bookedAt: day('2026-04-01'),
    checkIn: day(first),
    checkOut: day('2026-05-13'),
    nights: nights.length,
    leadTimeDays: 30,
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
    updatedAt: day('2026-04-01'),
  };
}

const FIXTURE = [
  res('R1', 'direct', 'processed', [
    ['2026-05-10', 10000],
    ['2026-05-11', 10000],
    ['2026-05-12', 10000],
  ]),
  res('R2', 'booking_com', 'confirmed', [
    ['2026-05-10', 15000],
    ['2026-05-11', 15000],
  ]),
  res('R3', 'booking_com', 'cancelled', [['2026-05-10', 99999]]),
  res('R4', 'expedia', 'started', [['2026-05-11', 20000]]),
];

async function seedFixture(db: Db, withInventory = true): Promise<void> {
  await ensureIndexes(db, { ingestTtlDays: 90 });
  await db.collection('properties').insertOne({ _id: 'prop_t' as never, currency: 'EUR' });
  if (withInventory) {
    await db.collection('room_categories').insertMany([
      { _id: 'prop_t:a' as never, propertyId: 'prop_t', key: 'standard', roomsAvailable: 6 },
      { _id: 'prop_t:b' as never, propertyId: 'prop_t', key: 'deluxe', roomsAvailable: 4 },
    ]);
  }
  await db.collection('reservations').insertMany(FIXTURE as never[]);
}

describe('daily_metrics (hand-computed fixture)', () => {
  const t = useTestDb();
  const ASOF = day('2026-12-20');
  let rows: DailyMetric[];

  const find = (d: string, channel: string): DailyMetric | undefined =>
    rows.find((r) => r.stayDate.getTime() === day(d).getTime() && r.channel === channel);

  beforeAll(async () => {
    const db = t.db();
    await seedFixture(db);
    await buildDailyMetrics(db, { asOf: ASOF });
    rows = await db.collection<DailyMetric>('daily_metrics').find().toArray();
  });

  it('writes one row per property, day and channel, plus an "all" row', () => {
    expect(rows).toHaveLength(9); // 05-10: 3 rows, 05-11: 4, 05-12: 2 // 05-10: all+2, 05-11: all+3, 05-12: all+1
  });

  it('excludes cancelled reservations', () => {
    expect(find('2026-05-10', 'booking_com')?.roomNet).toBe(15000);
  });

  it('computes rooms sold, occupancy, ADR and RevPAR for the all row', () => {
    expect(find('2026-05-10', 'all')).toMatchObject({
      roomsSold: 2,
      roomsAvailable: 10,
      roomNet: 25000,
      occupancy: 0.2,
      adr: 12500,
      revpar: 2500,
    });
    expect(find('2026-05-11', 'all')).toMatchObject({ roomsSold: 3, adr: 15000, revpar: 4500 });
    expect(find('2026-05-12', 'all')).toMatchObject({ roomsSold: 1, adr: 10000, revpar: 1000 });
  });

  it('channel rows use the property inventory as denominator', () => {
    expect(find('2026-05-10', 'direct')).toMatchObject({
      roomsSold: 1,
      occupancy: 0.1,
      adr: 10000,
    });
  });

  it('keeps a running total of room revenue per channel', () => {
    expect(find('2026-05-12', 'all')?.roomNetRunning).toBe(25000 + 45000 + 10000);
  });

  it('takes the currency from the reservations', () => {
    expect(rows.every((r) => r.currency === 'EUR')).toBe(true);
  });

  it('averages ADR over the 7 days ending at each day', () => {
    // all row: 12500 | avg(12500, 15000) = 13750 | avg(12500, 15000, 10000) = 12500
    expect(find('2026-05-10', 'all')?.adr7d).toBe(12500);
    expect(find('2026-05-11', 'all')?.adr7d).toBe(13750);
    expect(find('2026-05-12', 'all')?.adr7d).toBe(12500);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const db = t.db();
    await buildDailyMetrics(db, { asOf: ASOF });
    const again = await db.collection<DailyMetric>('daily_metrics').find().toArray();
    expect(again).toHaveLength(rows.length);
    expect(again).toEqual(rows);
  });
});

describe('daily_metrics: maturing stay dates', () => {
  const t = useTestDb();
  // asOf 05-17: 05-10 is 7 days old (settled); 05-11 (6) and 05-12 (5) are maturing.
  const ASOF = day('2026-05-17');
  let rows: DailyMetric[];
  const find = (d: string): DailyMetric | undefined =>
    rows.find((r) => r.stayDate.getTime() === day(d).getTime() && r.channel === 'all');

  beforeAll(async () => {
    await seedFixture(t.db());
    await buildDailyMetrics(t.db(), { asOf: ASOF });
    rows = await t.db().collection<DailyMetric>('daily_metrics').find().toArray();
  });

  it('settled day keeps its ratios', () => {
    expect(find('2026-05-10')).toMatchObject({
      maturing: false,
      adr: 12500,
      revpar: 2500,
      adr7d: 12500,
    });
  });

  it('maturing days have null ADR, RevPAR and ADR average, never 0, but keep the counts', () => {
    expect(find('2026-05-11')).toMatchObject({
      maturing: true,
      adr: null,
      revpar: null,
      adr7d: null,
      roomsSold: 3,
      roomNet: 45000,
      occupancy: 0.3,
    });
    expect(find('2026-05-12')).toMatchObject({ maturing: true, adr: null, revpar: null });
  });

  it('future stay dates are maturing too', async () => {
    await t
      .db()
      .collection('reservations')
      .insertOne(res('R5', 'direct', 'confirmed', [['2026-06-01', 12000]]) as never);
    await buildDailyMetrics(t.db(), { asOf: ASOF });
    const future = await t
      .db()
      .collection<DailyMetric>('daily_metrics')
      .findOne({ _id: 'prop_t|2026-06-01|all' });
    expect(future).toMatchObject({ maturing: true, adr: null, roomsSold: 1 });
  });
});

describe('daily_metrics: rebuild semantics', () => {
  const t = useTestDb();
  const ASOF = day('2026-12-20');

  beforeAll(async () => {
    await seedFixture(t.db());
    await buildDailyMetrics(t.db(), { asOf: ASOF });
  });

  it('removes rows that are no longer produced (everything on a day got cancelled)', async () => {
    const db = t.db();
    // R4 was the only expedia sale on 05-11 and the only start of 05-11's expedia row.
    await db
      .collection('reservations')
      .updateOne({ _id: 'R4' as never }, { $set: { status: 'cancelled' } });
    const s = await buildDailyMetrics(db, { asOf: ASOF });
    expect(s.removed).toBe(1);
    expect(
      await db.collection('daily_metrics').findOne({ _id: 'prop_t|2026-05-11|expedia' as never }),
    ).toBeNull();
    expect(
      await db.collection('daily_metrics').findOne({ _id: 'prop_t|2026-05-11|all' as never }),
    ).toMatchObject({
      roomsSold: 2,
      roomNet: 25000,
    });
  });
});

describe('daily_metrics: unknown inventory', () => {
  const t = useTestDb();

  it('uses null, not 0, for ratios that need inventory', async () => {
    await seedFixture(t.db(), false);
    await buildDailyMetrics(t.db(), { asOf: day('2026-12-20') });
    const row = await t
      .db()
      .collection<DailyMetric>('daily_metrics')
      .findOne({ _id: 'prop_t|2026-05-10|all' });
    expect(row).toMatchObject({ roomsAvailable: null, occupancy: null, revpar: null, adr: 12500 });
  });
});

describe('breakdowns (hand-computed fixture)', () => {
  const t = useTestDb();
  const filter = { propertyId: 'prop_t', from: day('2026-05-01'), to: day('2026-06-01') };

  beforeAll(async () => {
    await seedFixture(t.db());
    await buildDailyMetrics(t.db(), { asOf: day('2026-12-20') });
  });

  it('buckets sold reservations by lead time (all 30 days: the 1-2 months bucket)', async () => {
    const b = await reservationBreakdowns(t.db(), filter);
    expect(b.leadTime).toEqual([{ from: 30, label: '1-2 months', reservations: 3, roomNights: 6 }]);
  });

  it('buckets sold reservations by length of stay (cancelled R3 excluded)', async () => {
    const b = await reservationBreakdowns(t.db(), filter);
    expect(b.lengthOfStay).toEqual([
      { from: 1, label: '1 night', reservations: 1, roomNights: 1 },
      { from: 2, label: '2 nights', reservations: 1, roomNights: 2 },
      { from: 3, label: '3 nights', reservations: 1, roomNights: 3 },
    ]);
  });

  it('computes the cancellation rate by booking month (1 of 4 created in April)', async () => {
    const b = await reservationBreakdowns(t.db(), filter);
    expect(b.cancellation).toEqual([
      { bookingMonth: day('2026-04-01'), created: 4, cancelled: 1, cancellationRate: 0.25 },
    ]);
  });

  it('respects the check-in range', async () => {
    const b = await reservationBreakdowns(t.db(), {
      ...filter,
      from: day('2026-05-11'),
      to: day('2026-06-01'),
    });
    expect(b.cancellation[0]).toMatchObject({ created: 1, cancelled: 0 });
  });

  it('computes channel mix by rooms and revenue', async () => {
    const mix = await channelMix(t.db(), filter);
    expect(mix).toEqual([
      { channel: 'direct', roomsSold: 3, roomNet: 30000, roomShare: 0.5, revenueShare: 0.375 },
      {
        channel: 'booking_com',
        roomsSold: 2,
        roomNet: 30000,
        roomShare: 0.3333,
        revenueShare: 0.375,
      },
      { channel: 'expedia', roomsSold: 1, roomNet: 20000, roomShare: 0.1667, revenueShare: 0.25 },
    ]);
  });
});
