import { rngFor } from './rng.js';
import { DAY, HOUR, MINUTE, dateStr, parseDate, wholeMinute } from './time.js';
import { occupancyTarget, publishedRate } from './pricing.js';
import {
  CATEGORIES,
  CHANNELS,
  EXTRA_TAX_RATE,
  PROPERTIES,
  type CategoryKey,
  type ChannelKey,
  type PropertyDef,
} from './reference.js';

export type ScaleName = 'default' | 'small';

/** history/future in days; roomFactor multiplies physical inventory. */
export const SCALES: Record<
  ScaleName,
  { historyDays: number; futureDays: number; roomFactor: number }
> = {
  default: { historyDays: 365, futureDays: 91, roomFactor: 1 },
  small: { historyDays: 30, futureDays: 30, roomFactor: 0.1 },
};

export interface Night {
  date: string;
  net: number; // integer cents
  tax: number;
}

export interface Extra extends Night {
  /** When this extra was added to the booking (extras added later appear in later PMS versions). */
  addedMs: number;
}

/** The clean real-world reservation. Sources are derived from it; defects are injected afterwards. */
export interface TruthReservation {
  idx: number;
  id: string;
  number: string;
  propertyId: string;
  categoryKey: CategoryKey;
  channel: ChannelKey;
  channelRef: string | null;
  channelRoomType: string | null;
  createdMs: number;
  checkInMs: number;
  checkOutMs: number;
  cancelledMs: number | null;
  noShow: boolean;
  amendMs: number | null;
  adults: number;
  children: number;
  guestId: string;
  loyaltyTier: string;
  nights: Night[];
  extras: Extra[];
}

export interface RoomCategoryDoc {
  _id: string;
  propertyId: string;
  categoryId: string;
  key: CategoryKey;
  name: string;
  roomsAvailable: number;
  channelRoomTypes: readonly string[];
}

export interface World {
  seed: number;
  scale: ScaleName;
  asOfDate: string;
  asOfMs: number;
  /** Data cut-off: nothing at or after this instant has happened yet. */
  nowMs: number;
  startMs: number;
  startDate: string;
  endMs: number;
  properties: readonly PropertyDef[];
  roomCategories: RoomCategoryDoc[];
  reservations: TruthReservation[];
}

export const inventory = (p: PropertyDef, cat: CategoryKey, scale: ScaleName): number =>
  Math.max(1, Math.round(p.rooms[cat] * SCALES[scale].roomFactor));

const LOS = [
  { value: 1, weight: 20 },
  { value: 2, weight: 30 },
  { value: 3, weight: 25 },
  { value: 4, weight: 12 },
  { value: 5, weight: 7 },
  { value: 7, weight: 5 },
  { value: 10, weight: 1 },
];
const AVG_LOS = 2.83;
const AVG_CANCEL = CHANNELS.reduce((s, c) => s + (c.share / 100) * c.cancelP, 0);
const WARMUP_DAYS = 10; // generate arrivals before the window so early days are not artificially empty

export function buildWorld(params: { seed: number; asOf: string; scale: ScaleName }): World {
  const { seed, scale } = params;
  const cfg = SCALES[scale];
  const asOfMs = parseDate(params.asOf);
  const nowMs = asOfMs + DAY;
  const startMs = asOfMs - cfg.historyDays * DAY;
  const endMs = asOfMs + cfg.futureDays * DAY;
  const rng = rngFor(seed, 'world');

  // Capacity ledger: active (non-cancelled) rooms per property|category|night. Never exceeds
  // inventory, so with defects OFF occupancy can never go above 100%.
  const usage = new Map<string, number>();
  const drafts: Omit<TruthReservation, 'idx' | 'id' | 'number' | 'channelRef'>[] = [];

  for (const p of PROPERTIES) {
    for (let day = startMs - WARMUP_DAYS * DAY; day <= endMs; day += DAY) {
      for (const cat of CATEGORIES) {
        const inv = inventory(p, cat.key, scale);
        // Expected arrivals so that active occupancy ~ target (cancelled bookings need extra arrivals).
        const lambda = (inv * occupancyTarget(day)) / AVG_LOS / (1 - AVG_CANCEL);
        let arrivals = Math.floor(lambda);
        if (rng.chance(lambda - arrivals)) arrivals++;

        for (let k = 0; k < arrivals; k++) {
          const channel = rng.weighted(CHANNELS.map((c) => ({ value: c, weight: c.share })));
          const los = rng.weighted(LOS);
          const checkOutMs = day + los * DAY;
          if (checkOutMs <= startMs) continue;

          // Lead time: exponential-ish, mean ~35 days, capped at 300.
          const lead = Math.min(300, Math.floor(-Math.log(1 - rng.next()) * 35));
          const createdMs = day - lead * DAY + rng.int(0, 20) * HOUR + rng.int(0, 59) * MINUTE;
          if (createdMs >= nowMs) continue; // not booked yet as of "now" (this is what makes future pace realistic)

          // Cancellation (only counts if it has already happened by "now").
          let cancelledMs: number | null = null;
          let noShow = false;
          if (rng.chance(channel.cancelP)) {
            if (rng.chance(0.1)) {
              const ms = Math.max(day + 20 * HOUR, createdMs + HOUR);
              if (ms < nowMs) {
                cancelledMs = ms;
                noShow = true;
              }
            } else {
              const ms = wholeMinute(
                createdMs + Math.max(HOUR, rng.float(0.05, 1) * (day - createdMs)),
              );
              if (ms < nowMs) cancelledMs = ms;
            }
          }

          const nightMs = Array.from({ length: los }, (_, i) => day + i * DAY);
          if (cancelledMs === null) {
            const keys = nightMs.map((ms) => `${p.id}|${cat.key}|${dateStr(ms)}`);
            if (keys.some((key) => (usage.get(key) ?? 0) >= inv)) continue; // sold out
            for (const key of keys) usage.set(key, (usage.get(key) ?? 0) + 1);
          }

          const discount = rng.pick([1, 1, 1, 0.95, 0.9]);
          const nights: Night[] = nightMs.map((ms) => {
            const net = Math.round(publishedRate(seed, p, cat.key, ms) * 100 * discount);
            return { date: dateStr(ms), net, tax: Math.round(net * p.taxRate) };
          });

          const extras: Extra[] = [];
          const makeExtra = (addedMs: number): Extra => {
            const net = rng.int(30, 120) * 50;
            return {
              date: dateStr(rng.pick(nightMs)),
              net,
              tax: Math.round(net * EXTRA_TAX_RATE),
              addedMs,
            };
          };
          if (rng.chance(0.25)) extras.push(makeExtra(createdMs));

          // Amendment: an extra added some time after booking, before cancellation/arrival.
          let amendMs: number | null = null;
          if (rng.chance(0.06)) {
            const lo = createdMs + HOUR;
            const hi = Math.min(cancelledMs ?? day, nowMs) - 1;
            if (hi > lo) {
              amendMs = wholeMinute(rng.int(lo, hi));
              extras.push(makeExtra(amendMs));
            }
          }

          drafts.push({
            propertyId: p.id,
            categoryKey: cat.key,
            channel: channel.key,
            channelRoomType: channel.refPrefix ? rng.pick(cat.channelRoomTypes) : null,
            createdMs,
            checkInMs: day,
            checkOutMs,
            cancelledMs,
            noShow,
            amendMs,
            adults: rng.weighted([
              { value: 1, weight: 25 },
              { value: 2, weight: 60 },
              { value: 3, weight: 10 },
              { value: 4, weight: 5 },
            ]),
            children: rng.chance(0.2) ? rng.int(1, 2) : 0,
            guestId: `g_${rng.int(1, 25000)}`,
            loyaltyTier: rng.weighted([
              { value: 'none', weight: 70 },
              { value: 'silver', weight: 18 },
              { value: 'gold', weight: 9 },
              { value: 'platinum', weight: 3 },
            ]),
            nights,
            extras,
          });
        }
      }
    }
  }

  // Stable ordering, then assign ids/refs: same inputs -> same ids.
  drafts.sort(
    (a, b) =>
      a.createdMs - b.createdMs ||
      a.propertyId.localeCompare(b.propertyId) ||
      a.categoryKey.localeCompare(b.categoryKey) ||
      a.checkInMs - b.checkInMs,
  );
  const prefixOf = new Map(CHANNELS.map((c) => [c.key, c.refPrefix]));
  const reservations: TruthReservation[] = drafts.map((d, idx) => {
    const prefix = prefixOf.get(d.channel);
    return {
      ...d,
      idx,
      id: `res_${String(idx + 1).padStart(6, '0')}`,
      number: `${1000 + Math.floor(idx / 90)}-${10 + (idx % 90)}`,
      channelRef: prefix ? `${prefix}-${90_000_000 + idx}` : null,
    };
  });

  const roomCategories: RoomCategoryDoc[] = PROPERTIES.flatMap((p) =>
    CATEGORIES.map((c) => ({
      _id: `${p.id}:${c.id}`,
      propertyId: p.id,
      categoryId: c.id,
      key: c.key,
      name: c.name,
      roomsAvailable: inventory(p, c.key, scale),
      channelRoomTypes: c.channelRoomTypes,
    })),
  );

  return {
    seed,
    scale,
    asOfDate: params.asOf,
    asOfMs,
    nowMs,
    startMs,
    startDate: dateStr(startMs),
    endMs,
    properties: PROPERTIES,
    roomCategories,
    reservations,
  };
}
