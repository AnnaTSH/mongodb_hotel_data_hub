import { HOUR, dateStr, isoUtc, localIso } from './time.js';
import { CATEGORIES, CHANNELS, utcOffsetHours } from './reference.js';
import { compSetRate, publishedRate } from './pricing.js';
import { inventory, type TruthReservation, type World } from './world.js';

export type SourceName = 'pms' | 'channel' | 'rates';
export type Payload = Record<string, unknown>;

/**
 * One payload as delivered to us. Written to NDJSON as {batchDate, payload}; `key` and `order`
 * are internal (used by defect injection and for a stable delivery order) and never written.
 */
export interface Delivery {
  source: SourceName;
  /** Delivery batch day (YYYY-MM-DD). Ingest groups by this; the replay for pickup uses it. */
  batchDate: string;
  order: number;
  key: string;
  payload: Payload;
}

const pmsChannelName = new Map(CHANNELS.map((c) => [c.key, c.pmsName]));
const commission = new Map(CHANNELS.map((c) => [c.key, c.commissionPct]));

/** Earliest batch is a backfill: anything older is delivered on the first history day. */
const batchOf = (world: World, ms: number): string => {
  const d = dateStr(ms);
  return d < world.startDate ? world.startDate : d;
};

type PmsState = 'Confirmed' | 'Started' | 'Processed' | 'Canceled';

function pmsPayload(r: TruthReservation, state: PmsState, ms: number): Payload {
  const items = [
    ...r.nights.map((n) => ({
      type: 'NightRevenue',
      date: n.date,
      net: n.net,
      tax: n.tax,
      currency: 'EUR',
    })),
    ...r.extras
      .filter((e) => e.addedMs <= ms)
      .map((e) => ({ type: 'Extra', date: e.date, net: e.net, tax: e.tax, currency: 'EUR' })),
  ];
  return {
    id: r.id,
    number: r.number,
    propertyId: r.propertyId,
    state,
    createdUtc: isoUtc(r.createdMs),
    updatedUtc: isoUtc(ms),
    startUtc: isoUtc(r.checkInMs),
    endUtc: isoUtc(r.checkOutMs),
    roomCategoryId: `cat_${r.categoryKey}`,
    channel: pmsChannelName.get(r.channel),
    adults: r.adults,
    children: r.children,
    guestId: r.guestId,
    items,
  };
}

/** PMS = event stream: every state change is a full snapshot of the reservation. */
export function buildPms(world: World): Delivery[] {
  const out: Delivery[] = [];
  for (const r of world.reservations) {
    const versions: { state: PmsState; ms: number }[] = [{ state: 'Confirmed', ms: r.createdMs }];
    if (r.amendMs !== null) versions.push({ state: 'Confirmed', ms: r.amendMs });
    if (r.cancelledMs !== null) {
      versions.push({ state: 'Canceled', ms: r.cancelledMs });
    } else if (r.checkOutMs + 11 * HOUR < world.nowMs) {
      versions.push({ state: 'Processed', ms: r.checkOutMs + 11 * HOUR });
    } else if (r.checkInMs + 14 * HOUR < world.nowMs) {
      versions.push({ state: 'Started', ms: r.checkInMs + 14 * HOUR });
    }
    for (const v of versions) {
      out.push({
        source: 'pms',
        batchDate: batchOf(world, v.ms),
        order: v.ms,
        key: r.id,
        payload: pmsPayload(r, v.state, v.ms),
      });
    }
  }
  return out;
}

/** Channel feed: only OTA bookings. Flat, different vocabulary, local timestamps, gross prices. */
export function buildChannel(world: World): Delivery[] {
  const props = new Map(world.properties.map((p) => [p.id, p]));
  const out: Delivery[] = [];
  for (const r of world.reservations) {
    if (r.channelRef === null) continue;
    const p = props.get(r.propertyId);
    if (!p) continue;
    // Room nights only, tax included, as a decimal (SPEC 4.2).
    const grossCents = r.nights.reduce((s, n) => s + n.net + n.tax, 0);
    const make = (status: string, ms: number): Delivery => ({
      source: 'channel',
      batchDate: batchOf(world, ms),
      order: ms,
      key: r.id,
      payload: {
        bookingRef: r.channelRef,
        pmsConfirmationNumber: r.number,
        hotelCode: p.code,
        source: r.channel,
        status,
        bookedAt: localIso(r.createdMs, utcOffsetHours(p, r.createdMs)),
        modifiedAt: localIso(ms, utcOffsetHours(p, ms)),
        checkIn: dateStr(r.checkInMs),
        checkOut: dateStr(r.checkOutMs),
        roomType: r.channelRoomType,
        totalPrice: { amount: grossCents / 100, currency: p.currency },
        commissionPct: commission.get(r.channel) ?? 0,
      },
    });
    out.push(make('booked', r.createdMs));
    if (r.cancelledMs !== null) out.push(make(r.noShow ? 'no_show' : 'cancelled', r.cancelledMs));
  }
  return out;
}

/** Rates/comp-set: one record per property x category x night. Past nights arrive on the night itself. */
export function buildRates(world: World): Delivery[] {
  const out: Delivery[] = [];
  for (const p of world.properties) {
    for (const cat of CATEGORIES) {
      for (let ms = world.startMs; ms <= world.endMs; ms += 86_400_000) {
        const date = dateStr(ms);
        out.push({
          source: 'rates',
          batchDate: date <= world.asOfDate ? date : world.asOfDate,
          order: out.length,
          key: `${date}|${p.id}|${cat.id}`,
          payload: {
            date,
            propertyId: p.id,
            roomCategory: cat.name,
            publishedRate: publishedRate(world.seed, p, cat.key, ms),
            compSetAvgRate: compSetRate(world.seed, p, cat.key, ms),
            roomsAvailable: inventory(p, cat.key, world.scale),
          },
        });
      }
    }
  }
  return out;
}
