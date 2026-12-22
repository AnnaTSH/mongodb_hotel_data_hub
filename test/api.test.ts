import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import pino from 'pino';
import { createApp } from '../src/api/app.js';
import { overallStatus } from '../src/api/routes/dq.js';
import { ensureIndexes } from '../src/db/indexes.js';
import { useTestDb } from './helpers.js';

const KEY = 'test-key';
const day = (s: string): Date => new Date(`${s}T00:00:00Z`);

/** Reservation with only the fields the API reads or filters on. */
function res(
  id: string,
  checkIn: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    _id: id,
    propertyId: 'prop_a',
    keys: { pms: id },
    status: 'confirmed',
    channel: 'direct',
    checkIn: day(checkIn),
    checkOut: day(checkIn),
    nights: 1,
    lineage: { pmsBatchId: 'b1', channelBatchId: null, schemaVersion: 2, matchedBy: null },
    dq: { channelPriceDiffPct: null, flags: ['no_show'] },
    ...over,
  };
}

function metric(
  stay: string,
  channel: string,
  rooms: number,
  net: number,
): Record<string, unknown> {
  return {
    _id: `prop_a|${stay}|${channel}`,
    propertyId: 'prop_a',
    stayDate: day(stay),
    channel,
    roomsSold: rooms,
    roomNet: net,
    occupancy: rooms / 10,
    adr: null,
  };
}

const snap = (stay: string, snapshot: string, rooms: number, rev: number) => ({
  _id: `prop_a|${snapshot}|${stay}`,
  propertyId: 'prop_a',
  snapshotDate: day(snapshot),
  stayDate: day(stay),
  daysOut: 0,
  roomsOnBooks: rooms,
  revenueOnBooks: rev,
});

const dqRun = (check: string, status: string, ranAt: string) => ({
  check,
  status,
  observed: 1,
  threshold: 0,
  sampleIds: [],
  ranAt: new Date(ranAt),
});

describe('API', () => {
  const t = useTestDb();
  let app: Express;
  const get = (path: string) => request(app).get(path).set('x-api-key', KEY);

  beforeAll(async () => {
    const db = t.db();
    await ensureIndexes(db, { ingestTtlDays: 90 });
    app = createApp(db, { apiKey: KEY, log: pino({ level: 'silent' }) });
    await db.collection('properties').insertMany([
      { _id: 'prop_a', name: 'A' },
      { _id: 'prop_b', name: 'B' },
    ] as never[]);
    // Five reservations of prop_a; two share check-in 05-02 so the cursor must break ties by _id.
    await db
      .collection('reservations')
      .insertMany([
        res('r1', '2026-05-01'),
        res('r2', '2026-05-02'),
        res('r3', '2026-05-02', { status: 'cancelled', channel: 'expedia' }),
        res('r4', '2026-05-03', { channel: 'booking_com' }),
        res('r5', '2026-05-04'),
        res('x1', '2026-05-01', { propertyId: 'prop_b' }),
      ] as never[]);
    await db.collection('daily_metrics').insertMany([
      metric('2026-05-01', 'all', 5, 50000),
      metric('2026-05-01', 'direct', 3, 28000),
      metric('2026-05-01', 'expedia', 2, 22000),
      metric('2026-05-03', 'all', 4, 40000), // 05-02 has no row: no sales
      metric('2026-05-03', 'direct', 4, 40000),
    ] as never[]);
    await db
      .collection('pickup_snapshots')
      .insertMany([
        snap('2026-05-10', '2026-05-01', 4, 40000),
        snap('2026-05-10', '2026-05-08', 7, 72000),
      ] as never[]);
    await db
      .collection('dq_runs')
      .insertMany([
        dqRun('freshness', 'fail', '2026-05-01T06:00:00Z'),
        dqRun('freshness', 'pass', '2026-05-02T06:00:00Z'),
        dqRun('freshness', 'warn', '2026-05-03T06:00:00Z'),
        dqRun('duplicates', 'pass', '2026-05-03T06:00:00Z'),
      ] as never[]);
  });

  describe('auth and errors', () => {
    it('/health is open and reports the database', async () => {
      const r = await request(app).get('/health');
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ status: 'ok', db: 'up' });
    });

    it('rejects a missing or wrong key with 401 in the error shape', async () => {
      for (const r of [
        await request(app).get('/properties'),
        await request(app).get('/properties').set('x-api-key', 'nope'),
      ]) {
        expect(r.status).toBe(401);
        expect(r.body).toEqual({
          error: { code: 'unauthorized', message: expect.any(String) },
        });
      }
    });

    it('unknown route is a 404 in the error shape', async () => {
      const r = await get('/nothing');
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe('not_found');
    });
  });

  describe('GET /properties', () => {
    it('lists properties', async () => {
      const r = await get('/properties');
      expect(r.status).toBe(200);
      expect(r.body.data.map((p: { _id: string }) => p._id)).toEqual(['prop_a', 'prop_b']);
    });

    it('rejects unknown query parameters', async () => {
      expect((await get('/properties?x=1')).status).toBe(400);
    });
  });

  describe('GET /reservations/:id', () => {
    it('returns one reservation with lineage and dq flags', async () => {
      const r = await get('/reservations/r1');
      expect(r.status).toBe(200);
      expect(r.body.data.lineage.pmsBatchId).toBe('b1');
      expect(r.body.data.dq.flags).toEqual(['no_show']);
    });

    it('404 for an unknown id', async () => {
      const r = await get('/reservations/nope');
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe('not_found');
    });
  });

  describe('GET /reservations', () => {
    const ids = (r: request.Response): string[] => r.body.data.map((d: { _id: string }) => d._id);

    it('requires propertyId and validates parameters', async () => {
      expect((await get('/reservations')).status).toBe(400);
      expect((await get('/reservations?propertyId=prop_a&status=weird')).status).toBe(400);
      expect((await get('/reservations?propertyId=prop_a&limit=0')).status).toBe(400);
      expect((await get('/reservations?propertyId=prop_a&limit=201')).status).toBe(400);
      expect((await get('/reservations?propertyId=prop_a&checkInFrom=2026-02-31')).status).toBe(
        400,
      );
      expect((await get('/reservations?propertyId=prop_a&cursor=garbage')).status).toBe(400);
    });

    it('filters by property, status, channel and check-in range (inclusive)', async () => {
      expect(ids(await get('/reservations?propertyId=prop_a'))).toEqual([
        'r1',
        'r2',
        'r3',
        'r4',
        'r5',
      ]);
      expect(ids(await get('/reservations?propertyId=prop_a&status=cancelled'))).toEqual(['r3']);
      expect(ids(await get('/reservations?propertyId=prop_a&channel=booking_com'))).toEqual(['r4']);
      expect(
        ids(
          await get('/reservations?propertyId=prop_a&checkInFrom=2026-05-02&checkInTo=2026-05-03'),
        ),
      ).toEqual(['r2', 'r3', 'r4']);
    });

    it('pages with a cursor: no gaps, no duplicates, ties on checkIn broken by _id', async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const r: request.Response = await get(
          `/reservations?propertyId=prop_a&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
        );
        expect(r.status).toBe(200);
        seen.push(...ids(r));
        cursor = r.body.nextCursor;
        pages++;
      } while (cursor && pages < 10);
      expect(pages).toBe(3);
      expect(seen).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
    });

    it('last page has a null cursor when the result ends exactly on the limit', async () => {
      const r = await get('/reservations?propertyId=prop_a&limit=5');
      expect(r.body.nextCursor).toBeNull();
    });

    it('reads the page off the index, no in-memory sort', async () => {
      const plan = await t
        .db()
        .collection('reservations')
        .find({ propertyId: 'prop_a' })
        .sort({ checkIn: 1, _id: 1 })
        .limit(3)
        .explain('queryPlanner');
      const text = JSON.stringify(plan.queryPlanner.winningPlan);
      expect(text).toContain('idx_property_checkin_id');
      expect(text).not.toContain('"SORT"');
    });
  });

  describe('GET /metrics/daily', () => {
    it('returns the property total rows by default; days without sales are absent', async () => {
      const r = await get('/metrics/daily?propertyId=prop_a&from=2026-05-01&to=2026-05-03');
      expect(r.status).toBe(200);
      expect(
        r.body.data.map((d: { stayDate: string; channel: string }) => [d.stayDate, d.channel]),
      ).toEqual([
        ['2026-05-01T00:00:00.000Z', 'all'],
        ['2026-05-03T00:00:00.000Z', 'all'],
      ]);
    });

    it('groupBy=channel returns channel rows only, and they add up to the all row', async () => {
      const r = await get(
        '/metrics/daily?propertyId=prop_a&from=2026-05-01&to=2026-05-01&groupBy=channel',
      );
      const rows = r.body.data as { channel: string; roomsSold: number }[];
      expect(rows.map((d) => d.channel)).toEqual(['direct', 'expedia']);
      expect(rows.reduce((s, d) => s + d.roomsSold, 0)).toBe(5);
    });

    it('validates the range', async () => {
      expect((await get('/metrics/daily?from=2026-05-01')).status).toBe(400);
      expect((await get('/metrics/daily?from=2026-05-03&to=2026-05-01')).status).toBe(400);
      expect((await get('/metrics/daily?from=2025-01-01&to=2026-05-01')).status).toBe(400); // > 366 days
      expect((await get('/metrics/daily?from=2026-05-01&to=2026-05-02&groupBy=hotel')).status).toBe(
        400,
      );
    });
  });

  describe('GET /metrics/pickup', () => {
    it('returns pickup of the snapshot minus N days, as in readPickup', async () => {
      const r = await get(
        '/metrics/pickup?propertyId=prop_a&from=2026-05-10&to=2026-05-10&snapshotDate=2026-05-08&days=7',
      );
      expect(r.status).toBe(200);
      expect(r.body.data).toHaveLength(1);
      expect(r.body.data[0]).toMatchObject({
        roomsOnBooks: 7,
        pickupRooms: 3,
        pickupRevenue: 32000,
      });
    });

    it('null, not 0, when the baseline snapshot is unknown', async () => {
      const r = await get(
        '/metrics/pickup?propertyId=prop_a&from=2026-05-10&to=2026-05-10&snapshotDate=2026-05-08&days=3',
      );
      expect(r.body.data[0].pickupRooms).toBeNull();
    });

    it('requires propertyId and snapshotDate', async () => {
      expect(
        (await get('/metrics/pickup?from=2026-05-10&to=2026-05-10&snapshotDate=2026-05-08')).status,
      ).toBe(400);
      expect(
        (await get('/metrics/pickup?propertyId=prop_a&from=2026-05-10&to=2026-05-10')).status,
      ).toBe(400);
    });
  });

  describe('GET /metrics/channel-mix', () => {
    it('returns shares by channel over the inclusive range', async () => {
      const r = await get('/metrics/channel-mix?propertyId=prop_a&from=2026-05-01&to=2026-05-03');
      expect(r.status).toBe(200);
      const rows = r.body.data as { channel: string; roomsSold: number; roomShare: number }[];
      // direct 3 + 4 = 7, expedia 2 -> shares 7/9 and 2/9. The 'all' rows are not counted.
      expect(rows.map((d) => [d.channel, d.roomsSold, d.roomShare])).toEqual([
        ['direct', 7, 0.7778],
        ['expedia', 2, 0.2222],
      ]);
    });

    it('includes the last day of the range', async () => {
      const r = await get('/metrics/channel-mix?propertyId=prop_a&from=2026-05-03&to=2026-05-03');
      expect(r.body.data).toHaveLength(1);
    });

    it('validates the range', async () => {
      expect((await get('/metrics/channel-mix')).status).toBe(400);
    });
  });

  describe('GET /dq/status and /dq/history', () => {
    it('status: latest result per check and the worst status overall', async () => {
      const r = await get('/dq/status');
      expect(r.status).toBe(200);
      const checks = r.body.data.checks as { check: string; status: string }[];
      expect(checks.map((c) => [c.check, c.status])).toEqual([
        ['duplicates', 'pass'],
        ['freshness', 'warn'],
      ]);
      expect(r.body.data.overall).toBe('warn');
    });

    it('overall status rules, including "unknown" for no results', () => {
      expect(overallStatus([])).toBe('unknown');
      expect(overallStatus(['pass', 'pass'])).toBe('pass');
      expect(overallStatus(['pass', 'fail', 'warn'])).toBe('fail');
    });

    it('history: one check, newest first, paged by range', async () => {
      const p1 = await get('/dq/history?check=freshness&limit=2');
      expect(p1.body.data.map((d: { status: string }) => d.status)).toEqual(['warn', 'pass']);
      expect(p1.body.nextCursor).not.toBeNull();
      const p2 = await get(`/dq/history?check=freshness&limit=2&before=${p1.body.nextCursor}`);
      expect(p2.body.data.map((d: { status: string }) => d.status)).toEqual(['fail']);
      expect(p2.body.nextCursor).toBeNull();
    });

    it('history: requires a check, rejects a bad cursor, unknown check is empty', async () => {
      expect((await get('/dq/history')).status).toBe(400);
      expect((await get('/dq/history?check=freshness&before=garbage')).status).toBe(400);
      const r = await get('/dq/history?check=nothing');
      expect(r.body.data).toEqual([]);
    });
  });
});
