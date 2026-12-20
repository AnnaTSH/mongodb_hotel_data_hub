import { beforeAll, describe, expect, it } from 'vitest';
import type { Db } from 'mongodb';
import { ensureIndexes } from '../src/db/indexes.js';
import { DEFECT_KEYS } from '../src/generator/defects.js';
import { DEFAULT_AS_OF, generate } from '../src/generator/index.js';
import { ingestReference, ingestSource } from '../src/ingest/ingest.js';
import { payloadHash } from '../src/ingest/hash.js';
import {
  buildReservation,
  diffDaysUtc,
  mapChannel,
  mapChannelStatus,
  mapPmsState,
  matchBookings,
  parseTimestamp,
  type ChannelMatchView,
  type ChannelPayload,
  type PmsMatchView,
  type PmsPayload,
  type Reference,
  type Reservation,
} from '../src/normalise/canonical.js';
import { normalise } from '../src/normalise/normalise.js';
import { useTestDb } from './helpers.js';

const REF: Reference = {
  properties: new Map([['prop_bcn_01', { currency: 'EUR' }]]),
  propertyByCode: new Map([['BCN01', 'prop_bcn_01']]),
  categoryById: new Map([['cat_deluxe', 'deluxe']]),
  categoryByRoomType: new Map([['Deluxe King', 'deluxe']]),
};

const pmsPayload = (over: Partial<PmsPayload> = {}): PmsPayload => ({
  id: 'res_1',
  number: '1042-77',
  propertyId: 'prop_bcn_01',
  state: 'Confirmed',
  createdUtc: '2026-03-02T10:15:00Z',
  updatedUtc: '2026-03-02T10:15:00Z',
  startUtc: '2026-05-10T00:00:00Z',
  endUtc: '2026-05-12T00:00:00Z',
  roomCategoryId: 'cat_deluxe',
  channel: 'Booking.com',
  adults: 2,
  guestId: 'g_1',
  items: [
    { type: 'NightRevenue', date: '2026-05-10', net: 14500, tax: 1450, currency: 'EUR' },
    { type: 'NightRevenue', date: '2026-05-11', net: 14500, tax: 1450, currency: 'EUR' },
    { type: 'Extra', date: '2026-05-11', net: 2000, tax: 420, currency: 'EUR' },
  ],
  ...over,
});

const channelPayload = (over: Partial<ChannelPayload> = {}): ChannelPayload => ({
  bookingRef: 'BK-1',
  pmsConfirmationNumber: '1042-77',
  hotelCode: 'BCN01',
  source: 'booking_com',
  status: 'booked',
  bookedAt: '2026-03-02T11:15:00+01:00',
  modifiedAt: '2026-03-02T11:15:00+01:00',
  checkIn: '2026-05-10',
  checkOut: '2026-05-12',
  roomType: 'Deluxe King',
  totalPrice: { amount: 319, currency: 'EUR' }, // 2 x (14500 + 1450) cents
  ...over,
});

const built = (r: Reservation | string): Reservation => {
  if (typeof r === 'string') throw new Error(`build failed: ${r}`);
  return r;
};

describe('vocabulary mapping', () => {
  it('maps PMS states, including the US spelling', () => {
    expect(mapPmsState('Canceled')).toBe('cancelled');
    expect(mapPmsState('Confirmed')).toBe('confirmed');
    expect(mapPmsState('Started')).toBe('started');
    expect(mapPmsState('Processed')).toBe('processed');
    expect(mapPmsState('Weird')).toBeNull();
  });
  it('maps channel statuses; no_show is a cancellation', () => {
    expect(mapChannelStatus('booked')).toBe('booked');
    expect(mapChannelStatus('cancelled')).toBe('cancelled');
    expect(mapChannelStatus('no_show')).toBe('cancelled');
  });
  it('maps channel spellings to one key', () => {
    expect(mapChannel('Booking.com')).toBe('booking_com');
    expect(mapChannel('booking_com')).toBe('booking_com');
    expect(mapChannel('Expedia')).toBe('expedia');
    expect(mapChannel('Direct')).toBe('direct');
    expect(mapChannel('Carrier pigeon')).toBeNull();
  });
});

describe('time handling (UTC only)', () => {
  it('parses a local offset into the right UTC instant', () => {
    expect(parseTimestamp('2026-03-02T00:10:00+01:00')?.toISOString()).toBe(
      '2026-03-01T23:10:00.000Z',
    );
  });
  it('lead time uses UTC dates: a just-after-local-midnight booking counts from the previous UTC day', () => {
    const r = built(
      buildReservation(
        { payload: pmsPayload({ createdUtc: '2026-03-01T23:10:00Z' }), batchId: 'b1' },
        null,
        REF,
      ),
    );
    expect(r.leadTimeDays).toBe(70); // 2026-03-01 -> 2026-05-10, not 69
    expect(diffDaysUtc(new Date('2026-03-01T23:59:59Z'), new Date('2026-03-02T00:00:01Z'))).toBe(1);
  });
});

describe('buildReservation', () => {
  it('builds money in integer minor units, nightly and nights', () => {
    const r = built(buildReservation({ payload: pmsPayload(), batchId: 'b1' }, null, REF));
    expect(r.revenue).toEqual({ currency: 'EUR', roomNet: 29000, extrasNet: 2000, tax: 3320 });
    expect(r.nights).toBe(2);
    expect(r.nightly.map((n) => [n.date.toISOString(), n.net])).toEqual([
      ['2026-05-10T00:00:00.000Z', 14500],
      ['2026-05-11T00:00:00.000Z', 14500],
    ]);
    expect(r.roomCategory).toBe('deluxe');
    expect(r.channel).toBe('booking_com');
    expect(r.status).toBe('confirmed');
  });

  it('reads the renamed category field (schema v2) and the v1 name the same way', () => {
    const v1 = built(buildReservation({ payload: pmsPayload(), batchId: 'b' }, null, REF));
    const rest: Partial<PmsPayload> = pmsPayload();
    delete rest.roomCategoryId;
    const v2 = built(
      buildReservation(
        { payload: { ...pmsPayload(), ...rest, categoryId: 'cat_deluxe' }, batchId: 'b' },
        null,
        REF,
      ),
    );
    expect(v1.roomCategory).toBe('deluxe');
    expect(v2.roomCategory).toBe('deluxe');
    expect([v1.lineage.schemaVersion, v2.lineage.schemaVersion]).toEqual([1, 2]);
  });

  it('records lineage and the channel key; omits channelRef when unmatched (sparse index)', () => {
    const withCh = built(
      buildReservation(
        { payload: pmsPayload(), batchId: 'p1' },
        { payload: channelPayload(), batchId: 'c1', by: 'number' },
        REF,
      ),
    );
    expect(withCh.keys).toEqual({ pms: 'res_1', pmsNumber: '1042-77', channelRef: 'BK-1' });
    expect(withCh.lineage).toEqual({
      pmsBatchId: 'p1',
      channelBatchId: 'c1',
      schemaVersion: 1,
      matchedBy: 'number',
    });
    expect(withCh.dq).toEqual({ channelPriceDiffPct: 0, flags: [] });

    const without = built(buildReservation({ payload: pmsPayload(), batchId: 'p1' }, null, REF));
    expect('channelRef' in without.keys).toBe(false);
    expect(without.lineage.channelBatchId).toBeNull();
    expect(without.dq.flags).toEqual(['pms_missing_in_channel']);
  });

  it('direct bookings without a channel booking are not flagged as missing', () => {
    const r = built(
      buildReservation({ payload: pmsPayload({ channel: 'Direct' }), batchId: 'p' }, null, REF),
    );
    expect(r.dq.flags).toEqual([]);
  });

  it('flags price beyond tolerance but not within it', () => {
    const within = channelPayload({ totalPrice: { amount: 319 * 1.004, currency: 'EUR' } });
    const beyond = channelPayload({ totalPrice: { amount: 319 * 1.03, currency: 'EUR' } });
    const f = (c: ChannelPayload) =>
      built(
        buildReservation(
          { payload: pmsPayload(), batchId: 'p' },
          { payload: c, batchId: 'c', by: 'number' },
          REF,
        ),
      ).dq;
    expect(f(within).flags).toEqual([]);
    expect(f(beyond).flags).toEqual(['channel_price_beyond_tolerance']);
    expect(f(beyond).channelPriceDiffPct).toBeCloseTo(3, 1);
  });

  it('flags a status disagreement and a no-show, and takes updatedAt from the newest source', () => {
    const r = built(
      buildReservation(
        { payload: pmsPayload(), batchId: 'p' },
        {
          payload: channelPayload({ status: 'no_show', modifiedAt: '2026-05-12T08:00:00+02:00' }),
          batchId: 'c',
          by: 'number',
        },
        REF,
      ),
    );
    expect(r.dq.flags).toEqual(['channel_status_mismatch', 'no_show']);
    expect(r.updatedAt.toISOString()).toBe('2026-05-12T06:00:00.000Z');
  });

  it('flags a channel bookedAt that disagrees with the PMS once converted to UTC', () => {
    const r = built(
      buildReservation(
        { payload: pmsPayload(), batchId: 'p' },
        {
          payload: channelPayload({ bookedAt: '2026-03-02T10:15:00+01:00' }),
          batchId: 'c',
          by: 'number',
        },
        REF,
      ),
    );
    expect(r.dq.flags).toContain('booked_at_mismatch');
  });

  it('flags unknown vocabulary instead of failing', () => {
    const r = built(
      buildReservation(
        { payload: pmsPayload({ roomCategoryId: 'cat_x', channel: 'Pigeon' }), batchId: 'p' },
        null,
        REF,
      ),
    );
    expect(r.roomCategory).toBeNull();
    expect(r.dq.flags).toEqual(['unknown_channel', 'unknown_room_category']);
  });

  it('rejects an unknown state', () => {
    expect(
      buildReservation({ payload: pmsPayload({ state: 'Weird' }), batchId: 'p' }, null, REF),
    ).toBe('bad_state');
  });
});

describe('matchBookings', () => {
  const pms = (id: string, over: Partial<PmsMatchView> = {}): PmsMatchView => ({
    id,
    number: `n-${id}`,
    propertyId: 'prop_bcn_01',
    checkIn: '2026-05-10',
    checkOut: '2026-05-12',
    roomCategory: 'deluxe',
    channel: 'booking_com',
    roomGrossCents: 31900,
    ...over,
  });
  const ch = (ref: string, over: Partial<ChannelMatchView> = {}): ChannelMatchView => ({
    bookingRef: ref,
    pmsConfirmationNumber: undefined,
    propertyId: 'prop_bcn_01',
    checkIn: '2026-05-10',
    checkOut: '2026-05-12',
    roomCategory: 'deluxe',
    channel: 'booking_com',
    grossCents: 31900,
    ...over,
  });

  it('matches by confirmation number', () => {
    const m = matchBookings([pms('a')], [ch('B1', { pmsConfirmationNumber: 'n-a' })]);
    expect(m.pairs.get('a')).toEqual({ bookingRef: 'B1', by: 'number' });
    expect(m.unmatched).toEqual([]);
  });

  it('falls back to property, dates, category, channel and price when the number is missing', () => {
    const m = matchBookings([pms('a')], [ch('B1')]);
    expect(m.pairs.get('a')).toEqual({ bookingRef: 'B1', by: 'fallback' });
  });

  it('fallback accepts a price within tolerance and rejects one beyond it', () => {
    expect(matchBookings([pms('a')], [ch('B1', { grossCents: 32000 })]).pairs.size).toBe(1); // +0.31%
    const far = matchBookings([pms('a')], [ch('B1', { grossCents: 33000 })]); // +3.4%
    expect(far.pairs.size).toBe(0);
    expect(far.unmatched).toEqual([{ bookingRef: 'B1', reason: 'no_candidate' }]);
  });

  it('fallback is not used when a key is present but unknown (that is an orphan)', () => {
    const m = matchBookings([pms('a')], [ch('B1', { pmsConfirmationNumber: '0000-1' })]);
    expect(m.pairs.size).toBe(0);
    expect(m.unmatched).toEqual([{ bookingRef: 'B1', reason: 'unknown_pms_number' }]);
  });

  it('refuses to guess when two PMS reservations fit', () => {
    const m = matchBookings([pms('a'), pms('b')], [ch('B1')]);
    expect(m.pairs.size).toBe(0);
    expect(m.unmatched).toEqual([{ bookingRef: 'B1', reason: 'ambiguous' }]);
  });

  it('refuses to guess when two bookings compete for one PMS reservation', () => {
    const m = matchBookings([pms('a')], [ch('B1'), ch('B2')]);
    expect(m.pairs.size).toBe(0);
    expect(m.unmatched.map((u) => u.reason)).toEqual(['ambiguous', 'ambiguous']);
  });

  it('a PMS reservation claimed by number is not available to the fallback', () => {
    const m = matchBookings(
      [pms('a'), pms('b')],
      [ch('B1', { pmsConfirmationNumber: 'n-a' }), ch('B2')],
    );
    expect(m.pairs.get('a')?.bookingRef).toBe('B1');
    expect(m.pairs.get('b')).toEqual({ bookingRef: 'B2', by: 'fallback' });
  });

  it('a second booking with the same number is a duplicate claim', () => {
    const m = matchBookings(
      [pms('a')],
      [ch('B1', { pmsConfirmationNumber: 'n-a' }), ch('B2', { pmsConfirmationNumber: 'n-a' })],
    );
    expect(m.unmatched).toEqual([{ bookingRef: 'B2', reason: 'duplicate_claim' }]);
  });
});

/** Insert one raw document directly, as ingest would have stored it. */
async function insertRaw(
  db: Db,
  collection: string,
  sourceId: string,
  payload: object,
  batchId: string,
) {
  await db.collection(collection).insertOne({
    sourceId,
    payload,
    _ingest: {
      source: collection,
      batchId,
      batchDate: '2026-01-01',
      ingestedAt: new Date(),
      payloadHash: payloadHash(payload),
    },
  });
}

describe('normalise: versions (real MongoDB, hand-built fixture)', () => {
  const t = useTestDb();
  beforeAll(async () => {
    const db = t.db();
    await ensureIndexes(db, { ingestTtlDays: 90 });
    await db
      .collection('properties')
      .insertOne({ _id: 'prop_bcn_01' as never, code: 'BCN01', currency: 'EUR' });
    await db.collection('room_categories').insertOne({
      _id: 'p:cat_deluxe' as never,
      categoryId: 'cat_deluxe',
      key: 'deluxe',
      channelRoomTypes: ['Deluxe King'],
    });

    // res_1: delivered OUT OF ORDER: the Canceled version (newest updatedUtc) arrives BEFORE the amendment.
    const confirmed = pmsPayload({ id: 'res_1', number: 'n-1' });
    const amended = pmsPayload({
      id: 'res_1',
      number: 'n-1',
      updatedUtc: '2026-03-05T09:00:00Z',
      items: [
        ...pmsPayload().items,
        { type: 'Extra', date: '2026-05-10', net: 1000, tax: 210, currency: 'EUR' },
      ],
    });
    const canceled = pmsPayload({
      id: 'res_1',
      number: 'n-1',
      state: 'Canceled',
      updatedUtc: '2026-05-20T09:00:00Z', // late: after the stay
      items: amended.items, // a PMS snapshot carries every earlier amendment
    }); // late: after the stay
    await insertRaw(db, 'raw_pms_reservations', 'res_1', canceled, 'b3');
    await insertRaw(db, 'raw_pms_reservations', 'res_1', confirmed, 'b1');
    await insertRaw(db, 'raw_pms_reservations', 'res_1', amended, 'b2');

    // res_2: amendment arrives after the original; the amended version must win.
    await insertRaw(
      db,
      'raw_pms_reservations',
      'res_2',
      pmsPayload({ id: 'res_2', number: 'n-2', channel: 'Direct' }),
      'b1',
    );
    await insertRaw(
      db,
      'raw_pms_reservations',
      'res_2',
      pmsPayload({
        id: 'res_2',
        number: 'n-2',
        channel: 'Direct',
        state: 'Started',
        updatedUtc: '2026-05-10T14:00:00Z',
      }),
      'b2',
    );

    // Channel for res_1: string order and time order DISAGREE across offsets, so a string sort would pick the wrong one.
    const booked = channelPayload({
      bookingRef: 'BK-1',
      pmsConfirmationNumber: 'n-1',
      modifiedAt: '2026-03-02T23:30:00+01:00',
    }); // 22:30Z
    const cancelled = channelPayload({
      bookingRef: 'BK-1',
      pmsConfirmationNumber: 'n-1',
      status: 'cancelled',
      modifiedAt: '2026-03-02T23:45:00+02:00',
    }); // 21:45Z: EARLIER instant, LATER string
    await insertRaw(db, 'raw_channel_bookings', 'BK-1', cancelled, 'c2');
    await insertRaw(db, 'raw_channel_bookings', 'BK-1', booked, 'c1');
  });

  it('latest PMS version wins by updatedUtc, not by arrival order (late cancellation, amendment)', async () => {
    const s = await normalise(t.db());
    expect(s.pmsLatest).toBe(2);
    const r1 = await t.db().collection<Reservation>('reservations').findOne({ _id: 'res_1' });
    expect(r1?.status).toBe('cancelled');
    expect(r1?.lineage.pmsBatchId).toBe('b3');
    expect(r1?.revenue.extrasNet).toBe(3000); // the amendment's extra is part of the cancelled snapshot
    const r2 = await t.db().collection<Reservation>('reservations').findOne({ _id: 'res_2' });
    expect(r2?.status).toBe('started');
    expect(r2?.lineage.pmsBatchId).toBe('b2');
  });

  it('latest channel version is chosen by instant, not by string (local offsets)', async () => {
    const r1 = await t.db().collection<Reservation>('reservations').findOne({ _id: 'res_1' });
    expect(r1?.lineage.channelBatchId).toBe('c1'); // the "booked" version has the later instant
    expect(r1?.keys.channelRef).toBe('BK-1');
  });

  it('is idempotent: a second run modifies nothing', async () => {
    const again = await normalise(t.db());
    expect(again.inserted).toBe(0);
    expect(again.modified).toBe(0);
    expect(again.unchanged).toBe(2);
  });
});

describe('normalise: generated dataset with every defect (real MongoDB)', () => {
  const t = useTestDb();
  const gen = generate({
    seed: 42,
    asOf: DEFAULT_AS_OF,
    scale: 'small',
    defects: new Set(DEFECT_KEYS),
  });
  const lines = (f: string): string[] => (gen.files[f] ?? '').split('\n');
  const defects = gen.manifest.defects;
  let first: Awaited<ReturnType<typeof normalise>>;
  let second: Awaited<ReturnType<typeof normalise>>;

  beforeAll(async () => {
    const db = t.db();
    await ensureIndexes(db, { ingestTtlDays: 90 });
    await ingestReference(db, JSON.parse(gen.files['reference.json'] ?? '{}'));
    await ingestSource(db, 'pms', lines('pms_reservations.ndjson'));
    await ingestSource(db, 'channel', lines('channel_bookings.ndjson'));
    first = await normalise(db);
    second = await normalise(db);
  });

  it('builds exactly one reservation per real-world reservation', async () => {
    expect(first.written).toBe(gen.manifest.clean.reservations);
    expect(await t.db().collection('reservations').countDocuments()).toBe(
      gen.manifest.clean.reservations,
    );
    expect(first.invalid).toBe(0);
  });

  it('a second run changes nothing', () => {
    expect(second.inserted).toBe(0);
    expect(second.modified).toBe(0);
    expect(second.unchanged).toBe(first.written);
  });

  it('every reservation has lineage and a valid status', async () => {
    const col = t.db().collection('reservations');
    expect(
      await col.countDocuments({
        $or: [
          { 'lineage.pmsBatchId': { $in: [null, ''] } },
          { 'lineage.schemaVersion': { $nin: [1, 2] } },
          { status: { $nin: ['confirmed', 'started', 'processed', 'cancelled'] } },
        ],
      }),
    ).toBe(0);
  });

  it('cancellations equal the truth even though late cancellations arrive after the stay', async () => {
    expect(await t.db().collection('reservations').countDocuments({ status: 'cancelled' })).toBe(
      gen.manifest.clean.cancelled,
    );
  });

  it('PMS-only orphans are flagged; every reservation without a channel booking is explained', async () => {
    const pmsOnly = defects.orphans?.details?.pmsOnly as string[];
    expect(pmsOnly.length).toBeGreaterThan(0);
    const flagged = await t
      .db()
      .collection('reservations')
      .find({ 'dq.flags': 'pms_missing_in_channel' }, { projection: { _id: 1 } })
      .toArray();
    const ids = new Set(flagged.map((d) => String(d._id)));
    for (const id of pmsOnly) expect(ids.has(id)).toBe(true);
  });

  it('channel-only orphans never become reservations', async () => {
    const orphans = defects.orphans?.details?.channelOnly as string[];
    expect(
      await t
        .db()
        .collection('reservations')
        .countDocuments({ 'keys.channelRef': { $in: orphans } }),
    ).toBe(0);
  });

  it('bookings without pmsConfirmationNumber are matched by the fallback', () => {
    expect(first.matchedByFallback).toBeGreaterThan(0);
    expect(first.matchedByNumber).toBeGreaterThan(first.matchedByFallback);
  });

  it('price mismatches beyond tolerance are flagged and none within tolerance are', async () => {
    const beyond = new Set(defects.priceMismatch?.details?.beyondTolerance as string[]);
    const flagged = await t
      .db()
      .collection('reservations')
      .find(
        { 'dq.flags': 'channel_price_beyond_tolerance' },
        { projection: { 'keys.channelRef': 1 } },
      )
      .toArray();
    expect(flagged.length).toBeGreaterThan(0);
    for (const d of flagged) expect(beyond.has(String(d.keys.channelRef))).toBe(true);
  });

  it('timezone-shifted bookings keep a consistent UTC lead time (no booked_at mismatch, never negative)', async () => {
    const col = t.db().collection('reservations');
    expect(await col.countDocuments({ 'dq.flags': 'booked_at_mismatch' })).toBe(0);
    expect(await col.countDocuments({ leadTimeDays: { $lt: 0 } })).toBe(0);
  });

  it('reads both schema versions around the drift date', async () => {
    const col = t.db().collection('reservations');
    expect(await col.countDocuments({ 'lineage.schemaVersion': 1 })).toBeGreaterThan(0);
    expect(await col.countDocuments({ 'lineage.schemaVersion': 2 })).toBeGreaterThan(0);
    expect(await col.countDocuments({ roomCategory: null })).toBe(0);
  });
});
