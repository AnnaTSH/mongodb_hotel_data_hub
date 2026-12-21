import { beforeAll, describe, expect, it } from 'vitest';
import type { Reservation } from '../src/normalise/canonical.js';
import { ensureIndexes } from '../src/db/indexes.js';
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

describe('daily_metrics (hand-computed fixture)', () => {
  const t = useTestDb();
  const ASOF = day('2026-12-20');
  let rows: DailyMetric[];

  const find = (d: string, channel: string): DailyMetric | undefined =>
    rows.find((r) => r.stayDate.getTime() === day(d).getTime() && r.channel === channel);

  beforeAll(async () => {
    const db = t.db();
    await ensureIndexes(db, { ingestTtlDays: 90 });
    await db.collection('properties').insertOne({ _id: 'prop_t' as never, currency: 'EUR' });
    await db.collection('room_categories').insertMany([
      { _id: 'prop_t:a' as never, propertyId: 'prop_t', key: 'standard', roomsAvailable: 6 },
      { _id: 'prop_t:b' as never, propertyId: 'prop_t', key: 'deluxe', roomsAvailable: 4 },
    ]);
    await db.collection('reservations').insertMany(FIXTURE as never[]);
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

  it('is idempotent: a second run changes nothing', async () => {
    const db = t.db();
    await buildDailyMetrics(db, { asOf: ASOF });
    const again = await db.collection<DailyMetric>('daily_metrics').find().toArray();
    expect(again).toHaveLength(rows.length);
    expect(again).toEqual(rows);
  });
});

describe.todo(
  'maturing stay dates get null ADR/RevPAR, not 0 (add fixture rows within 7 days of asOf)',
);
