import type { ChannelKey } from '../normalise/canonical.js';

/** Statuses that count as "rooms sold" (SPEC 6.3). Cancelled is excluded. */
export const SOLD_STATUSES = ['confirmed', 'started', 'processed'] as const;

/** One document per (propertyId, stayDate, channel). `channel: 'all'` is the property total for that day. */
export interface DailyMetric {
  _id: string; // `${propertyId}|${yyyy-mm-dd}|${channel}`, stable so $merge is idempotent
  propertyId: string;
  stayDate: Date; // midnight UTC
  channel: ChannelKey | 'all';
  currency: string;
  roomsSold: number;
  roomsAvailable: number | null; // property inventory (sum of room_categories.roomsAvailable); null if unknown
  roomNet: number; // integer cents, room revenue net of tax, extras excluded
  occupancy: number | null; // roomsSold / roomsAvailable (channel rows: share of the property's inventory)
  adr: number | null; // cents, rounded; null when roomsSold = 0 or the date is maturing
  revpar: number | null; // cents, rounded; null while maturing
  adr7d: number | null; // 7-day moving average of adr ($setWindowFields); null while maturing
  roomNetRunning: number; // running total of roomNet per property+channel ($setWindowFields)
  maturing: boolean; // stayDate within MATURING_DAYS of asOf: late cancellations may still arrive
}

/** Stay dates this close to asOf are "maturing": ADR and RevPAR are null (CLAUDE.md: null, not 0). */
export const MATURING_DAYS = 7;
