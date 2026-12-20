// Static reference data for the simulated hotel group.
export type CategoryKey = 'standard' | 'superior' | 'deluxe' | 'suite';
export type ChannelKey = 'direct' | 'booking_com' | 'expedia';

export interface PropertyDef {
  id: string;
  /** Code the channel feed uses for this hotel (the channel feed has no PMS property id). */
  code: string;
  name: string;
  city: string;
  currency: 'EUR';
  utcOffsetWinter: number;
  utcOffsetSummer: number;
  /** Room-night VAT rate. */
  taxRate: number;
  /** Price level relative to Barcelona. */
  rateFactor: number;
  /** Physical rooms per category (at scale "default"). */
  rooms: Record<CategoryKey, number>;
}

export const PROPERTIES: readonly PropertyDef[] = [
  {
    id: 'prop_bcn_01',
    code: 'BCN01',
    name: 'Hotel Barcelona Central',
    city: 'Barcelona',
    currency: 'EUR',
    utcOffsetWinter: 1,
    utcOffsetSummer: 2,
    taxRate: 0.1,
    rateFactor: 1,
    rooms: { standard: 48, superior: 36, deluxe: 24, suite: 12 },
  },
  {
    id: 'prop_lis_01',
    code: 'LIS01',
    name: 'Hotel Lisboa Riverside',
    city: 'Lisbon',
    currency: 'EUR',
    utcOffsetWinter: 0,
    utcOffsetSummer: 1,
    taxRate: 0.06,
    rateFactor: 0.85,
    rooms: { standard: 40, superior: 30, deluxe: 20, suite: 10 },
  },
  {
    id: 'prop_vie_01',
    code: 'VIE01',
    name: 'Hotel Wien Ring',
    city: 'Vienna',
    currency: 'EUR',
    utcOffsetWinter: 1,
    utcOffsetSummer: 2,
    taxRate: 0.1,
    rateFactor: 0.95,
    rooms: { standard: 44, superior: 32, deluxe: 20, suite: 8 },
  },
];

export interface CategoryDef {
  key: CategoryKey;
  id: string;
  /** Name used by the rates feed (`roomCategory`). */
  name: string;
  baseRate: number;
  /** Names the channel feed uses; M3 must map these to the canonical category. */
  channelRoomTypes: readonly string[];
}

export const CATEGORIES: readonly CategoryDef[] = [
  {
    key: 'standard',
    id: 'cat_standard',
    name: 'Standard',
    baseRate: 110,
    channelRoomTypes: ['Standard Double', 'Standard Twin'],
  },
  {
    key: 'superior',
    id: 'cat_superior',
    name: 'Superior',
    baseRate: 140,
    channelRoomTypes: ['Superior Double', 'Superior Room'],
  },
  {
    key: 'deluxe',
    id: 'cat_deluxe',
    name: 'Deluxe',
    baseRate: 175,
    channelRoomTypes: ['Deluxe Double', 'Deluxe King'],
  },
  {
    key: 'suite',
    id: 'cat_suite',
    name: 'Suite',
    baseRate: 290,
    channelRoomTypes: ['Executive Suite', 'Junior Suite'],
  },
];

export interface ChannelDef {
  key: ChannelKey;
  /** Spelling used in PMS payloads. The channel feed uses `key`. */
  pmsName: string;
  share: number;
  cancelP: number;
  commissionPct: number;
  /** Booking-reference prefix; null for direct (no channel feed). */
  refPrefix: string | null;
}

export const CHANNELS: readonly ChannelDef[] = [
  { key: 'direct', pmsName: 'Direct', share: 30, cancelP: 0.08, commissionPct: 0, refPrefix: null },
  {
    key: 'booking_com',
    pmsName: 'Booking.com',
    share: 45,
    cancelP: 0.2,
    commissionPct: 15,
    refPrefix: 'BK',
  },
  {
    key: 'expedia',
    pmsName: 'Expedia',
    share: 25,
    cancelP: 0.17,
    commissionPct: 18,
    refPrefix: 'EX',
  },
];

/** Extras (breakfast, parking...) are taxed at a flat rate. */
export const EXTRA_TAX_RATE = 0.21;

/**
 * UTC offset of a property's local time at a given instant. Simplification: summer time is
 * April-October (real DST switches on the last Sunday of March/October).
 */
export function utcOffsetHours(p: PropertyDef, ms: number): number {
  const month = new Date(ms).getUTCMonth();
  return month >= 3 && month <= 9 ? p.utcOffsetSummer : p.utcOffsetWinter;
}
