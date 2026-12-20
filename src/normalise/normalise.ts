import type { AnyBulkWriteOperation, Db, Document } from 'mongodb';
import {
  ChannelSchema,
  DEFAULT_TOLERANCE_PCT,
  PmsSchema,
  buildReservation,
  channelMatchView,
  matchBookings,
  pmsMatchView,
  type ChannelPayload,
  type PmsMatchView,
  type PmsPayload,
  type Reference,
  type Reservation,
  type UnmatchedReason,
  type Versioned,
} from './canonical.js';

const CHUNK = 1000;

export interface NormaliseSummary {
  pmsLatest: number;
  channelLatest: number;
  /** Raw documents that failed the normalise-time shape check (should be 0 after ingest validation). */
  invalid: number;
  written: number;
  inserted: number;
  modified: number;
  unchanged: number;
  matchedByNumber: number;
  matchedByFallback: number;
  /** Channel bookings that could not be paired with a PMS reservation, by reason. */
  channelUnmatched: Record<UnmatchedReason, number>;
  /** Sample of unmatched booking refs (for M7 completeness and for eyeballing). */
  channelUnmatchedSample: string[];
  /** Count of reservations per dq flag. */
  flags: Record<string, number>;
}

/**
 * Latest PMS version per reservation.
 *  - $sort by (sourceId, payload.updatedUtc) is served by the raw_pms latest-version index, so no
 *    in-memory sort is needed. ISO-8601 UTC strings with a fixed `Z` sort chronologically.
 *  - $group + $last keeps the newest version, so out-of-order deliveries and late cancellations
 *    resolve by `updatedUtc`, not by arrival order.
 */
export const latestPmsPipeline = (): Document[] => [
  { $sort: { sourceId: 1, 'payload.updatedUtc': 1 } },
  {
    $group: {
      _id: '$sourceId',
      payload: { $last: '$payload' },
      batchId: { $last: '$_ingest.batchId' },
    },
  },
];

/**
 * Latest channel version per booking. Channel timestamps carry local offsets ("+01:00"), so a
 * string sort would be wrong: $dateFromString converts them to real instants first.
 */
export const latestChannelPipeline = (): Document[] => [
  // Parse the local-offset timestamp into a UTC date (falls back to bookedAt for the first version).
  {
    $addFields: {
      modifiedUtc: {
        $dateFromString: {
          dateString: { $ifNull: ['$payload.modifiedAt', '$payload.bookedAt'] },
          onError: null,
          onNull: null,
        },
      },
    },
  },
  // Oldest first, so $last below is the newest.
  { $sort: { sourceId: 1, modifiedUtc: 1 } },
  {
    $group: {
      _id: '$sourceId',
      payload: { $last: '$payload' },
      batchId: { $last: '$_ingest.batchId' },
    },
  },
];

/** Load reference data (written by ingest) into the lookup maps used for vocabulary mapping. */
export async function loadReference(db: Db): Promise<Reference> {
  const ref: Reference = {
    properties: new Map(),
    propertyByCode: new Map(),
    categoryById: new Map(),
    categoryByRoomType: new Map(),
  };
  for (const p of await db.collection('properties').find({}).toArray()) {
    const id = String(p._id);
    ref.properties.set(id, { currency: String(p.currency ?? 'EUR') });
    if (typeof p.code === 'string') ref.propertyByCode.set(p.code, id);
  }
  for (const c of await db.collection('room_categories').find({}).toArray()) {
    const key = String(c.key);
    ref.categoryById.set(String(c.categoryId), key);
    for (const t of (c.channelRoomTypes ?? []) as string[]) ref.categoryByRoomType.set(t, key);
  }
  return ref;
}

/**
 * Build or update canonical `reservations` from raw. Idempotent: documents are replaced by `_id`
 * with content derived only from raw (no `now()`), so unchanged reservations are no-op writes.
 */
export async function normalise(
  db: Db,
  opts: { tolerancePct?: number } = {},
): Promise<NormaliseSummary> {
  const tolerancePct = opts.tolerancePct ?? DEFAULT_TOLERANCE_PCT;
  const ref = await loadReference(db);
  let invalid = 0;

  // 1. Latest version of every PMS reservation and channel booking.
  const pms: Versioned<PmsPayload>[] = [];
  for await (const d of db
    .collection('raw_pms_reservations')
    .aggregate(latestPmsPipeline(), { allowDiskUse: true })) {
    const parsed = PmsSchema.safeParse(d.payload);
    if (parsed.success) pms.push({ payload: parsed.data, batchId: String(d.batchId) });
    else invalid++;
  }
  const channel: Versioned<ChannelPayload>[] = [];
  for await (const d of db
    .collection('raw_channel_bookings')
    .aggregate(latestChannelPipeline(), { allowDiskUse: true })) {
    const parsed = ChannelSchema.safeParse(d.payload);
    if (parsed.success) channel.push({ payload: parsed.data, batchId: String(d.batchId) });
    else invalid++;
  }

  // 2. Match PMS <-> channel (pure, in memory: the fallback rule needs candidate sets that are
  //    awkward to express in a single pipeline; see D16).
  const pmsViews: PmsMatchView[] = [];
  const usable: Versioned<PmsPayload>[] = [];
  for (const p of pms) {
    const v = pmsMatchView(p.payload, ref);
    if (v) {
      pmsViews.push(v);
      usable.push(p);
    } else invalid++;
  }
  const match = matchBookings(
    pmsViews,
    channel.map((c) => channelMatchView(c.payload, ref)),
    tolerancePct,
  );
  const channelByRef = new Map(channel.map((c) => [c.payload.bookingRef, c]));

  // 3. Build canonical documents.
  const docs: Reservation[] = [];
  const flags: Record<string, number> = {};
  let matchedByNumber = 0;
  let matchedByFallback = 0;
  for (const p of usable) {
    const pair = match.pairs.get(p.payload.id);
    const c = pair ? channelByRef.get(pair.bookingRef) : undefined;
    if (pair?.by === 'number') matchedByNumber++;
    if (pair?.by === 'fallback') matchedByFallback++;
    const built = buildReservation(p, c && pair ? { ...c, by: pair.by } : null, ref, tolerancePct);
    if (typeof built === 'string') {
      invalid++;
      continue;
    }
    for (const f of built.dq.flags) flags[f] = (flags[f] ?? 0) + 1;
    docs.push(built);
  }

  // 4. Write. replaceOne+upsert by _id: identical content is a no-op (modifiedCount 0).
  let inserted = 0;
  let modified = 0;
  const col = db.collection<Reservation>('reservations');
  for (let i = 0; i < docs.length; i += CHUNK) {
    const ops: AnyBulkWriteOperation<Reservation>[] = docs.slice(i, i + CHUNK).map((d) => ({
      replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true },
    }));
    const res = await col.bulkWrite(ops, { ordered: false });
    inserted += res.upsertedCount;
    modified += res.modifiedCount;
  }

  const channelUnmatched: Record<UnmatchedReason, number> = {
    unknown_pms_number: 0,
    duplicate_claim: 0,
    no_candidate: 0,
    ambiguous: 0,
  };
  for (const u of match.unmatched) channelUnmatched[u.reason]++;

  return {
    pmsLatest: pms.length,
    channelLatest: channel.length,
    invalid,
    written: docs.length,
    inserted,
    modified,
    unchanged: docs.length - inserted - modified,
    matchedByNumber,
    matchedByFallback,
    channelUnmatched,
    channelUnmatchedSample: match.unmatched.slice(0, 5).map((u) => u.bookingRef),
    flags,
  };
}
