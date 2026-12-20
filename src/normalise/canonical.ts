import { z } from 'zod';

// Pure functions only (no database): vocabulary mapping, matching and building a canonical
// reservation. Keeping them pure makes every rule unit-testable without MongoDB.

export const DAY_MS = 86_400_000;
/** Default PMS-vs-channel price tolerance (SPEC 6.5 reconciliation), in percent. */
export const DEFAULT_TOLERANCE_PCT = 0.5;

export type Status = 'confirmed' | 'started' | 'processed' | 'cancelled';
export type ChannelKey = 'direct' | 'booking_com' | 'expedia';

// ---------------------------------------------------------------------------------------------
// Source shapes. Only the fields normalise needs; everything else (e.g. loyaltyTier) is ignored.
// Ingest already guarantees the minimal structure, so a parse failure here is counted, not fatal.
// ---------------------------------------------------------------------------------------------

export const PmsSchema = z.object({
  id: z.string(),
  number: z.string().optional(),
  propertyId: z.string(),
  state: z.string(),
  createdUtc: z.string(),
  updatedUtc: z.string(),
  startUtc: z.string(),
  endUtc: z.string(),
  roomCategoryId: z.string().optional(), // schema v1
  categoryId: z.string().optional(), // schema v2 (renamed after the drift date)
  channel: z.string().optional(),
  adults: z.number(),
  children: z.number().optional(),
  guestId: z.string().optional(),
  items: z.array(
    z.object({
      type: z.string(),
      date: z.string(),
      net: z.number(),
      tax: z.number(),
      currency: z.string(),
    }),
  ),
});
export type PmsPayload = z.infer<typeof PmsSchema>;

export const ChannelSchema = z.object({
  bookingRef: z.string(),
  pmsConfirmationNumber: z.string().optional(),
  hotelCode: z.string().optional(),
  source: z.string().optional(),
  status: z.string(),
  bookedAt: z.string().optional(),
  modifiedAt: z.string().optional(),
  checkIn: z.string(),
  checkOut: z.string(),
  roomType: z.string().optional(),
  totalPrice: z.object({ amount: z.number(), currency: z.string() }),
});
export type ChannelPayload = z.infer<typeof ChannelSchema>;

/** A payload plus the ingest batch it came from (for lineage). */
export interface Versioned<T> {
  payload: T;
  batchId: string;
}

/** Reference data needed for mapping. Built from the `properties` and `room_categories` collections. */
export interface Reference {
  /** propertyId -> currency */
  properties: Map<string, { currency: string }>;
  /** channel hotelCode -> propertyId */
  propertyByCode: Map<string, string>;
  /** PMS category id (`cat_deluxe`) -> canonical key (`deluxe`) */
  categoryById: Map<string, string>;
  /** channel roomType ("Deluxe King") -> canonical key */
  categoryByRoomType: Map<string, string>;
}

// ---------------------------------------------------------------------------------------------
// Vocabulary mapping
// ---------------------------------------------------------------------------------------------

/** PMS state -> canonical status. `Canceled` (US spelling) -> `cancelled`. */
export function mapPmsState(state: string): Status | null {
  switch (state.toLowerCase()) {
    case 'confirmed':
      return 'confirmed';
    case 'started':
      return 'started';
    case 'processed':
      return 'processed';
    case 'canceled':
    case 'cancelled':
      return 'cancelled';
    default:
      return null;
  }
}

/** Channel status -> canonical status. `no_show` is a cancellation (the room is not sold). */
export function mapChannelStatus(status: string): 'booked' | 'cancelled' | null {
  switch (status.toLowerCase()) {
    case 'booked':
      return 'booked';
    case 'cancelled':
    case 'canceled':
    case 'no_show':
      return 'cancelled';
    default:
      return null;
  }
}

/** `Booking.com`, `booking_com`, `BOOKING COM` -> `booking_com`. Unknown names -> null. */
export function mapChannel(name: string | undefined): ChannelKey | null {
  if (name === undefined) return null;
  switch (name.toLowerCase().replace(/[^a-z]/g, '')) {
    case 'direct':
      return 'direct';
    case 'bookingcom':
      return 'booking_com';
    case 'expedia':
      return 'expedia';
    default:
      return null;
  }
}

/** PMS category id: v1 field name or the renamed v2 one. */
export const pmsCategoryId = (p: PmsPayload): string | undefined =>
  p.roomCategoryId ?? p.categoryId;

/** Schema version is read from the payload itself: the renamed field means v2. */
export const schemaVersionOf = (p: PmsPayload): 1 | 2 => (p.categoryId !== undefined ? 2 : 1);

// ---------------------------------------------------------------------------------------------
// Time and money
// ---------------------------------------------------------------------------------------------

/** Parse an ISO timestamp with `Z` or a local offset (`+01:00`) into a UTC Date. Null if invalid. */
export function parseTimestamp(s: string | undefined): Date | null {
  if (s === undefined) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** `2026-05-10` -> midnight UTC Date. Null if invalid. */
export function parseDay(s: string): Date | null {
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? parseTimestamp(`${s.slice(0, 10)}T00:00:00Z`) : null;
}

const utcMidnight = (d: Date): number => Math.floor(d.getTime() / DAY_MS) * DAY_MS;

/** Whole UTC calendar days between two instants (`to` minus `from`). Always UTC, never local. */
export const diffDaysUtc = (from: Date, to: Date): number =>
  Math.round((utcMidnight(to) - utcMidnight(from)) / DAY_MS);

/** Decimal currency amount -> integer minor units. Floats exist only in the simulated channel source. */
export const toCents = (amount: number): number => Math.round(amount * 100);

// ---------------------------------------------------------------------------------------------
// Matching PMS <-> channel
// ---------------------------------------------------------------------------------------------

/** What matching needs to know about a PMS reservation. */
export interface PmsMatchView {
  id: string;
  number: string | undefined;
  propertyId: string;
  checkIn: string; // YYYY-MM-DD
  checkOut: string;
  roomCategory: string | null;
  channel: ChannelKey | null;
  roomGrossCents: number;
}

/** What matching needs to know about a channel booking. */
export interface ChannelMatchView {
  bookingRef: string;
  pmsConfirmationNumber: string | undefined;
  propertyId: string | null;
  checkIn: string;
  checkOut: string;
  roomCategory: string | null;
  channel: ChannelKey | null;
  grossCents: number;
}

export type MatchedBy = 'number' | 'fallback';
export type UnmatchedReason =
  | 'unknown_pms_number' // key present but no PMS reservation has it
  | 'duplicate_claim' // key points at a PMS reservation another booking already claimed
  | 'no_candidate' // no key, and no PMS reservation fits the fallback rule
  | 'ambiguous'; // no key, and more than one fits (or two bookings compete for one)

export interface MatchResult {
  /** pms id -> channel bookingRef */
  pairs: Map<string, { bookingRef: string; by: MatchedBy }>;
  unmatched: { bookingRef: string; reason: UnmatchedReason }[];
}

export const priceDiffPct = (channelCents: number, pmsCents: number): number | null =>
  pmsCents === 0 ? null : ((channelCents - pmsCents) / pmsCents) * 100;

/**
 * Matching rules (documented in docs/decisions.md D17):
 *  1. Primary: channel `pmsConfirmationNumber` == PMS `number`.
 *  2. Fallback, only when the channel booking has NO confirmation number: same property, check-in,
 *     check-out, room category and channel, and price within `tolerancePct`. Matched only when
 *     exactly one PMS reservation fits and no other booking competes for it; otherwise left unmatched.
 *  A key that is present but unknown is NOT retried with the fallback: that is an orphan.
 */
export function matchBookings(
  pms: PmsMatchView[],
  channel: ChannelMatchView[],
  tolerancePct: number = DEFAULT_TOLERANCE_PCT,
): MatchResult {
  const pairs: MatchResult['pairs'] = new Map();
  const unmatched: MatchResult['unmatched'] = [];

  const byNumber = new Map<string, PmsMatchView>();
  for (const p of pms)
    if (p.number !== undefined && !byNumber.has(p.number)) byNumber.set(p.number, p);

  // Pass 1: primary key.
  const keyless: ChannelMatchView[] = [];
  for (const c of channel) {
    if (c.pmsConfirmationNumber === undefined) {
      keyless.push(c);
      continue;
    }
    const target = byNumber.get(c.pmsConfirmationNumber);
    if (!target) unmatched.push({ bookingRef: c.bookingRef, reason: 'unknown_pms_number' });
    else if (pairs.has(target.id))
      unmatched.push({ bookingRef: c.bookingRef, reason: 'duplicate_claim' });
    else pairs.set(target.id, { bookingRef: c.bookingRef, by: 'number' });
  }

  // Pass 2: fallback for keyless bookings, among PMS reservations not already claimed.
  const bucket = new Map<string, PmsMatchView[]>();
  const bucketKey = (prop: string, cin: string, cout: string, cat: string, ch: string) =>
    `${prop}|${cin}|${cout}|${cat}|${ch}`;
  for (const p of pms) {
    if (pairs.has(p.id) || p.roomCategory === null || p.channel === null) continue;
    const k = bucketKey(p.propertyId, p.checkIn, p.checkOut, p.roomCategory, p.channel);
    bucket.set(k, [...(bucket.get(k) ?? []), p]);
  }
  const candidatesOf = new Map<string, PmsMatchView[]>();
  const competitors = new Map<string, number>(); // pms id -> how many keyless bookings fit it
  for (const c of keyless) {
    if (c.propertyId === null || c.roomCategory === null || c.channel === null) {
      candidatesOf.set(c.bookingRef, []);
      continue;
    }
    const pool =
      bucket.get(bucketKey(c.propertyId, c.checkIn, c.checkOut, c.roomCategory, c.channel)) ?? [];
    const fits = pool.filter((p) => {
      const d = priceDiffPct(c.grossCents, p.roomGrossCents);
      return d !== null && Math.abs(d) <= tolerancePct;
    });
    candidatesOf.set(c.bookingRef, fits);
    for (const p of fits) competitors.set(p.id, (competitors.get(p.id) ?? 0) + 1);
  }
  for (const c of keyless) {
    const fits = candidatesOf.get(c.bookingRef) ?? [];
    const only = fits.length === 1 ? fits[0] : undefined;
    if (only && competitors.get(only.id) === 1)
      pairs.set(only.id, { bookingRef: c.bookingRef, by: 'fallback' });
    else
      unmatched.push({
        bookingRef: c.bookingRef,
        reason: fits.length === 0 ? 'no_candidate' : 'ambiguous',
      });
  }
  return { pairs, unmatched };
}

// ---------------------------------------------------------------------------------------------
// Canonical document
// ---------------------------------------------------------------------------------------------

export interface Reservation {
  _id: string;
  propertyId: string;
  keys: { pms: string; pmsNumber?: string; channelRef?: string };
  status: Status;
  channel: ChannelKey | null;
  bookedAt: Date;
  checkIn: Date;
  checkOut: Date;
  nights: number;
  leadTimeDays: number;
  roomCategory: string | null;
  guests: { adults: number; children: number; guestId?: string };
  revenue: { currency: string; roomNet: number; extrasNet: number; tax: number };
  nightly: { date: Date; net: number }[];
  lineage: {
    pmsBatchId: string;
    channelBatchId: string | null;
    schemaVersion: 1 | 2;
    matchedBy: MatchedBy | null;
  };
  dq: { channelPriceDiffPct: number | null; flags: string[] };
  /** Newest source timestamp that fed this document. Never `now()`, so re-runs are byte-identical. */
  updatedAt: Date;
}

/** Reasons a PMS payload cannot become a reservation at all (counted as `invalid`). */
export type BuildError = 'bad_state' | 'bad_dates';

export const roomGrossCents = (p: PmsPayload): number =>
  p.items.filter((i) => i.type === 'NightRevenue').reduce((s, i) => s + i.net + i.tax, 0);

/** Build the matching view of a PMS reservation. Null when the dates are unusable. */
export function pmsMatchView(p: PmsPayload, ref: Reference): PmsMatchView | null {
  const start = parseTimestamp(p.startUtc);
  const end = parseTimestamp(p.endUtc);
  if (!start || !end) return null;
  const cat = pmsCategoryId(p);
  return {
    id: p.id,
    number: p.number,
    propertyId: p.propertyId,
    checkIn: start.toISOString().slice(0, 10),
    checkOut: end.toISOString().slice(0, 10),
    roomCategory: (cat !== undefined ? ref.categoryById.get(cat) : undefined) ?? null,
    channel: mapChannel(p.channel),
    roomGrossCents: roomGrossCents(p),
  };
}

/** Build the matching view of a channel booking. */
export function channelMatchView(c: ChannelPayload, ref: Reference): ChannelMatchView {
  return {
    bookingRef: c.bookingRef,
    pmsConfirmationNumber: c.pmsConfirmationNumber,
    propertyId: c.hotelCode !== undefined ? (ref.propertyByCode.get(c.hotelCode) ?? null) : null,
    checkIn: c.checkIn,
    checkOut: c.checkOut,
    roomCategory:
      c.roomType !== undefined ? (ref.categoryByRoomType.get(c.roomType) ?? null) : null,
    channel: mapChannel(c.source),
    grossCents: toCents(c.totalPrice.amount),
  };
}

/**
 * Build one canonical reservation from the latest PMS version and (optionally) its matched channel
 * booking. PMS is authoritative for money, dates and status; the channel adds the booking reference
 * and is cross-checked, with disagreements recorded as `dq.flags` instead of being silently resolved.
 */
export function buildReservation(
  pms: Versioned<PmsPayload>,
  channel: (Versioned<ChannelPayload> & { by: MatchedBy }) | null,
  ref: Reference,
  tolerancePct: number = DEFAULT_TOLERANCE_PCT,
): Reservation | BuildError {
  const p = pms.payload;
  const status = mapPmsState(p.state);
  if (status === null) return 'bad_state';
  const checkIn = parseTimestamp(p.startUtc);
  const checkOut = parseTimestamp(p.endUtc);
  const bookedAt = parseTimestamp(p.createdUtc);
  const pmsUpdated = parseTimestamp(p.updatedUtc);
  if (!checkIn || !checkOut || !bookedAt || !pmsUpdated) return 'bad_dates';

  const flags = new Set<string>();

  const catId = pmsCategoryId(p);
  const roomCategory = (catId !== undefined ? ref.categoryById.get(catId) : undefined) ?? null;
  if (roomCategory === null) flags.add('unknown_room_category');
  const channelKey = mapChannel(p.channel);
  if (channelKey === null) flags.add('unknown_channel');
  const property = ref.properties.get(p.propertyId);
  if (!property) flags.add('unknown_property');

  // Money: integer minor units straight from the PMS items.
  const nightly = p.items
    .filter((i) => i.type === 'NightRevenue')
    .flatMap((i) => {
      const date = parseDay(i.date);
      return date ? [{ date, net: i.net }] : [];
    })
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  const extrasNet = p.items.filter((i) => i.type === 'Extra').reduce((s, i) => s + i.net, 0);
  const tax = p.items
    .filter((i) => i.type === 'NightRevenue' || i.type === 'Extra')
    .reduce((s, i) => s + i.tax, 0);
  if (p.items.some((i) => i.type !== 'NightRevenue' && i.type !== 'Extra'))
    flags.add('unknown_item_type');
  const nights = diffDaysUtc(checkIn, checkOut);
  if (nightly.length !== nights) flags.add('nights_mismatch');

  const keys: Reservation['keys'] = { pms: p.id };
  if (p.number !== undefined) keys.pmsNumber = p.number;

  let updatedAt = pmsUpdated;
  let priceDiff: number | null = null;
  if (channel) {
    const c = channel.payload;
    keys.channelRef = c.bookingRef; // omitted (not null) when unmatched, so the sparse unique index skips it
    if (channel.by === 'fallback') flags.add('channel_matched_by_fallback');

    const diff = priceDiffPct(toCents(c.totalPrice.amount), roomGrossCents(p));
    priceDiff = diff === null ? null : Math.round(diff * 1000) / 1000;
    if (diff !== null && Math.abs(diff) > tolerancePct) flags.add('channel_price_beyond_tolerance');

    const cStatus = mapChannelStatus(c.status);
    if (cStatus !== null && (cStatus === 'cancelled') !== (status === 'cancelled')) {
      flags.add('channel_status_mismatch');
    }
    if (c.status.toLowerCase() === 'no_show') flags.add('no_show');

    // The channel's local-offset timestamp must equal the PMS UTC one once converted.
    const cBooked = parseTimestamp(c.bookedAt);
    if (cBooked && Math.abs(cBooked.getTime() - bookedAt.getTime()) > 60_000)
      flags.add('booked_at_mismatch');

    const cModified = parseTimestamp(c.modifiedAt);
    if (cModified && cModified > updatedAt) updatedAt = cModified;
  } else if (channelKey !== null && channelKey !== 'direct') {
    flags.add('pms_missing_in_channel');
  }

  return {
    _id: p.id,
    propertyId: p.propertyId,
    keys,
    status,
    channel: channelKey,
    bookedAt,
    checkIn,
    checkOut,
    nights,
    leadTimeDays: diffDaysUtc(bookedAt, checkIn),
    roomCategory,
    guests: {
      adults: p.adults,
      children: p.children ?? 0,
      ...(p.guestId !== undefined ? { guestId: p.guestId } : {}),
    },
    revenue: {
      currency: p.items[0]?.currency ?? property?.currency ?? 'EUR',
      roomNet: nightly.reduce((s, n) => s + n.net, 0),
      extrasNet,
      tax,
    },
    nightly,
    lineage: {
      pmsBatchId: pms.batchId,
      channelBatchId: channel?.batchId ?? null,
      schemaVersion: schemaVersionOf(p),
      matchedBy: channel?.by ?? null,
    },
    dq: { channelPriceDiffPct: priceDiff, flags: [...flags].sort() },
    updatedAt,
  };
}
