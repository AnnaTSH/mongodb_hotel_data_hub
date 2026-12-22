import { Router } from 'express';
import type { Db, Document } from 'mongodb';
import { z } from 'zod';
import { badRequest } from '../errors.js';
import { parseQuery } from '../params.js';

type CheckStatus = 'pass' | 'warn' | 'fail';
const SEVERITY: Record<CheckStatus, number> = { pass: 0, warn: 1, fail: 2 };

const StatusQuery = z.strictObject({});
const HistoryQuery = z.strictObject({
  check: z.string().min(1).max(64),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  before: z.string().min(1).max(40).optional(), // cursor: ranAt of the last row of the previous page
});

/** Worst status wins; no results at all is "unknown", never "pass". */
export function overallStatus(statuses: CheckStatus[]): CheckStatus | 'unknown' {
  if (statuses.length === 0) return 'unknown';
  return statuses.reduce((worst, s) => (SEVERITY[s] > SEVERITY[worst] ? s : worst));
}

export function dqRoutes(db: Db): Router {
  const r = Router();
  const col = db.collection<Document>('dq_runs');

  // Latest result per check. Sorting by (check, ranAt desc) is the order of idx_check_ranat; $first per
  // check then takes the newest run without a second pass.
  r.get('/dq/status', async (req, res) => {
    parseQuery(req, StatusQuery);
    const latest = await col
      .aggregate<Document>([
        { $sort: { check: 1, ranAt: -1 } },
        { $group: { _id: '$check', run: { $first: '$$ROOT' } } },
        { $replaceRoot: { newRoot: '$run' } },
        { $sort: { check: 1 } },
      ])
      .toArray();
    res.json({
      data: { overall: overallStatus(latest.map((d) => d.status as CheckStatus)), checks: latest },
    });
  });

  // History of one check, newest first. Range pagination on ranAt (no skip): the next page asks for
  // runs strictly older than the last one returned.
  r.get('/dq/history', async (req, res) => {
    const q = parseQuery(req, HistoryQuery);
    let before: Date | undefined;
    if (q.before) {
      before = new Date(q.before);
      if (Number.isNaN(before.getTime())) throw badRequest('before: invalid cursor');
    }
    const rows = await col
      .find({ check: q.check, ...(before ? { ranAt: { $lt: before } } : {}) })
      .sort({ ranAt: -1 })
      .limit(q.limit + 1)
      .toArray();
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    const next = rows.length > q.limit && last ? (last.ranAt as Date).toISOString() : null;
    res.json({ data: page, nextCursor: next });
  });

  return r;
}
