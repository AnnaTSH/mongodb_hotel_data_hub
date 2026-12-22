import { Router } from 'express';
import type { Db, Document, Filter } from 'mongodb';
import { z } from 'zod';
import { badRequest, notFound } from '../errors.js';
import { isoDay, parseQuery, propertyId } from '../params.js';

/** Reservation ids are strings (`res_000123`), not ObjectIds. */
type ResDoc = Document & { _id: string };

const STATUSES = ['confirmed', 'started', 'processed', 'cancelled'] as const;
const CHANNELS = ['direct', 'booking_com', 'expedia'] as const;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const ListQuery = z
  .strictObject({
    propertyId, // required: it is the equality prefix of the index that serves this query (D23)
    status: z.enum(STATUSES).optional(),
    channel: z.enum(CHANNELS).optional(),
    checkInFrom: isoDay.optional(), // inclusive
    checkInTo: isoDay.optional(), // inclusive
    limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
    cursor: z.string().min(1).max(200).optional(),
  })
  .refine((q) => !q.checkInFrom || !q.checkInTo || q.checkInFrom <= q.checkInTo, {
    path: ['checkInTo'],
    message: 'must not be before checkInFrom',
  });

/** Where the previous page ended: the (checkIn, _id) of its last row. Opaque to clients. */
interface Position {
  c: number; // checkIn as epoch ms
  i: string; // _id
}

const encodeCursor = (p: Position): string => Buffer.from(JSON.stringify(p)).toString('base64url');

function decodeCursor(s: string): Position {
  try {
    const p = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Partial<Position>;
    if (typeof p.c === 'number' && Number.isFinite(p.c) && typeof p.i === 'string')
      return { c: p.c, i: p.i };
  } catch {
    // fall through to the error below
  }
  throw badRequest('cursor: invalid');
}

/**
 * Keyset condition: "strictly after the last row of the previous page in (checkIn, _id) order". It replaces
 * `skip` (CLAUDE.md), so page N costs the same as page 1. Written as a range (`checkIn >= c`) plus an
 * exclusion of the rows at `c` already served, NOT as `$or: [checkIn > c, (checkIn = c and _id > i)]`:
 * the `$or` makes MongoDB run two index scans and sort in memory (seen in explain); the range stays one scan.
 */
export function listFilter(q: z.output<typeof ListQuery>, after?: Position): Filter<ResDoc> {
  const and: Filter<ResDoc>[] = [{ propertyId: q.propertyId }];
  if (q.status) and.push({ status: q.status });
  if (q.channel) and.push({ channel: q.channel });
  if (q.checkInFrom) and.push({ checkIn: { $gte: q.checkInFrom } });
  if (q.checkInTo) and.push({ checkIn: { $lte: q.checkInTo } });
  if (after) {
    const c = new Date(after.c);
    and.push({ checkIn: { $gte: c } }, { $nor: [{ checkIn: c, _id: { $lte: after.i } }] });
  }
  return { $and: and };
}

export function reservationRoutes(db: Db): Router {
  const r = Router();
  const col = db.collection<ResDoc>('reservations');

  r.get('/reservations', async (req, res) => {
    const q = parseQuery(req, ListQuery);
    const after = q.cursor ? decodeCursor(q.cursor) : undefined;
    // Sort (checkIn, _id) matches idx_property_checkin_id, so the page is read straight off the index.
    // Fetch one extra row: if it exists there is a next page, no count query needed.
    const rows = await col
      .find(listFilter(q, after))
      .sort({ checkIn: 1, _id: 1 })
      .limit(q.limit + 1)
      .toArray();
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    const next =
      rows.length > q.limit && last
        ? encodeCursor({ c: (last.checkIn as Date).getTime(), i: String(last._id) })
        : null;
    res.json({ data: page, nextCursor: next });
  });

  r.get('/reservations/:id', async (req, res) => {
    const doc = await col.findOne({ _id: req.params.id });
    if (!doc) throw notFound(`reservation ${req.params.id} not found`);
    res.json({ data: doc });
  });

  return r;
}
