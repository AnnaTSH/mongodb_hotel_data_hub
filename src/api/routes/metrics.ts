import { Router } from 'express';
import type { Db, Document } from 'mongodb';
import { z } from 'zod';
import { channelMix } from '../../metrics/breakdowns.js';
import { readPickup } from '../../pickup/pickup.js';
import { checkRange, dayAfter, isoDay, parseQuery, propertyId } from '../params.js';

const Range = { from: isoDay, to: isoDay }; // inclusive on both ends

const DailyQuery = z
  .strictObject({
    propertyId: propertyId.optional(),
    ...Range,
    groupBy: z.literal('channel').optional(),
  })
  .superRefine(checkRange);

const ChannelMixQuery = z
  .strictObject({ propertyId: propertyId.optional(), ...Range })
  .superRefine(checkRange);

const PickupQuery = z
  .strictObject({
    propertyId, // required: without it the index prefix cannot be used (M5 note)
    ...Range, // stay-date range
    snapshotDate: isoDay,
    days: z.coerce.number().int().min(1).max(365).default(7),
  })
  .superRefine(checkRange);

export function metricsRoutes(db: Db): Router {
  const r = Router();

  // Pre-aggregated rows from daily_metrics (D20). A day without sales has no row: it is absent
  // from the response, not reported as 0.
  r.get('/metrics/daily', async (req, res) => {
    const q = parseQuery(req, DailyQuery);
    const filter: Document = {
      ...(q.propertyId ? { propertyId: q.propertyId } : {}),
      // Default: the property total row. groupBy=channel: the per-channel rows (the 'all' row would double count).
      channel: q.groupBy === 'channel' ? { $ne: 'all' } : 'all',
      stayDate: { $gte: q.from, $lte: q.to },
    };
    const rows = await db
      .collection('daily_metrics')
      .find(filter)
      .sort({ propertyId: 1, stayDate: 1, channel: 1 }) // the order of uniq_property_date_channel
      .toArray();
    res.json({ data: rows });
  });

  r.get('/metrics/pickup', async (req, res) => {
    const q = parseQuery(req, PickupQuery);
    const data = await readPickup(db, q);
    res.json({ data });
  });

  r.get('/metrics/channel-mix', async (req, res) => {
    const q = parseQuery(req, ChannelMixQuery);
    // channelMix takes [from, to); the API range is inclusive.
    const data = await channelMix(db, {
      propertyId: q.propertyId,
      from: q.from,
      to: dayAfter(q.to),
    });
    res.json({ data });
  });

  return r;
}
