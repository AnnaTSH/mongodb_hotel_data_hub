import type { Db } from 'mongodb';
import { MongoServerError } from 'mongodb';

export const RAW_COLLECTIONS = [
  'raw_pms_reservations',
  'raw_channel_bookings',
  'raw_rates',
] as const;

/** Create an index; if only the TTL changed (IndexOptionsConflict), update it in place with collMod. */
async function ensureTtlIndex(
  db: Db,
  collection: string,
  field: string,
  name: string,
  seconds: number,
) {
  try {
    await db
      .collection(collection)
      .createIndex({ [field]: 1 }, { name, expireAfterSeconds: seconds });
  } catch (err) {
    if (err instanceof MongoServerError && (err.code === 85 || err.code === 86)) {
      await db.command({ collMod: collection, index: { name, expireAfterSeconds: seconds } });
    } else {
      throw err;
    }
  }
}

/** Idempotent: safe to call on every command start. */
export async function ensureIndexes(db: Db, opts: { ingestTtlDays: number }): Promise<void> {
  const ttl = opts.ingestTtlDays * 86_400;

  for (const name of RAW_COLLECTIONS) {
    // Serves the idempotent ingest upsert (find "have we stored this exact payload?") and
    // guarantees no duplicate (source, sourceId, payloadHash) can ever exist.
    await db
      .collection(name)
      .createIndex(
        { '_ingest.source': 1, sourceId: 1, '_ingest.payloadHash': 1 },
        { name: 'uniq_source_id_hash', unique: true },
      );
    // Serves raw retention: MongoDB deletes raw docs `ingestTtlDays` after ingestion.
    await ensureTtlIndex(db, name, '_ingest.ingestedAt', 'ttl_ingested_at', ttl);
  }

  // Serves normalise: latest PMS version per reservation ($sort sourceId, updatedUtc then $group $last).
  await db
    .collection('raw_pms_reservations')
    .createIndex({ sourceId: 1, 'payload.updatedUtc': 1 }, { name: 'idx_latest_version' });

  // Serves the reject upsert (same bad payload in the same batch is stored once).
  await db
    .collection('raw_rejects')
    .createIndex({ source: 1, batchId: 1, payloadHash: 1 }, { name: 'uniq_reject', unique: true });
  // Serves reject retention, same policy as raw.
  await ensureTtlIndex(db, 'raw_rejects', 'rejectedAt', 'ttl_rejected_at', ttl);

  const reservations = db.collection('reservations');
  // Serves "reservations of a property by check-in range, optionally by status" (API list, metrics).
  // Order: equality (propertyId) -> sort/range (checkIn) -> status last, so one index scan returns
  // results already sorted by checkIn and filters status inside the index (see D18).
  await reservations.createIndex(
    { propertyId: 1, checkIn: 1, status: 1 },
    { name: 'idx_property_checkin_status' },
  );
  // Serves the API list /reservations: keyset pagination on (checkIn, _id) for one property. Ending the
  // key with _id lets the sort be read off the index (no in-memory sort); status/channel filter on the doc.
  await reservations.createIndex(
    { propertyId: 1, checkIn: 1, _id: 1 },
    { name: 'idx_property_checkin_id' },
  );
  // Serves lookup by channel booking reference and guarantees one reservation per booking.
  // Sparse: reservations without a channel booking omit the field (never null) and are skipped.
  await reservations.createIndex(
    { 'keys.channelRef': 1 },
    { name: 'uniq_channel_ref', unique: true, sparse: true },
  );
  // Serves the metrics scan over sold stays (SPEC 5.3, widened in D20): partial on every status that
  // counts as "rooms sold", so cancelled stays are not in it. Replaces the confirmed-only version.
  await reservations.dropIndex('idx_confirmed_by_checkin').catch((err: unknown) => {
    // IndexNotFound (27) is the normal case after the first run; anything else is a real error.
    if (!(err instanceof MongoServerError && err.code === 27)) throw err;
  });
  await reservations.createIndex(
    { propertyId: 1, checkIn: 1 },
    {
      name: 'idx_sold_by_checkin',
      partialFilterExpression: { status: { $in: ['confirmed', 'started', 'processed'] } },
    },
  );

  // Serves the unique $merge target key and API reads "metrics of a property by date range, per channel".
  await db
    .collection('daily_metrics')
    .createIndex(
      { propertyId: 1, stayDate: 1, channel: 1 },
      { name: 'uniq_property_date_channel', unique: true },
    );

  // Serves the unique $merge target key and "pickup for a property over a stay-date range, across snapshot dates"
  // (equality on property, range on stay date, then the snapshot dates we compare).
  await db
    .collection('pickup_snapshots')
    .createIndex(
      { propertyId: 1, stayDate: 1, snapshotDate: 1 },
      { name: 'uniq_property_stay_snapshot', unique: true },
    );

  // Serves /dq/status (newest run per check) and /dq/history (one check, newest first).
  await db.collection('dq_runs').createIndex({ check: 1, ranAt: -1 }, { name: 'idx_check_ranat' });
}
