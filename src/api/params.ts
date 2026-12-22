import type { Request } from 'express';
import { z } from 'zod';
import { fromZod } from './errors.js';

const DAY_MS = 86_400_000;
/** Longest date range a metrics endpoint accepts, so no request asks for unbounded work. */
export const MAX_RANGE_DAYS = 366;

/** `YYYY-MM-DD` only, a real calendar date, returned as midnight UTC (SPEC 3: stay dates are midnight UTC). */
export const isoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')
  .transform((s, ctx) => {
    const d = new Date(`${s}T00:00:00Z`);
    // Date rolls 2026-02-31 over to March; comparing the round trip catches that.
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
      ctx.addIssue({ code: 'custom', message: 'not a real calendar date' });
      return z.NEVER;
    }
    return d;
  });

export const propertyId = z.string().min(1).max(64);

/** Checks `from <= to` and the range cap. Used as `.superRefine` on schemas with `from` and `to`. */
export function checkRange(v: { from: Date; to: Date }, ctx: z.RefinementCtx): void {
  if (v.from > v.to)
    ctx.addIssue({ code: 'custom', path: ['to'], message: 'must not be before from' });
  else if ((v.to.getTime() - v.from.getTime()) / DAY_MS + 1 > MAX_RANGE_DAYS)
    ctx.addIssue({
      code: 'custom',
      path: ['to'],
      message: `range is longer than ${MAX_RANGE_DAYS} days`,
    });
}

/** Parse `req.query` with a strict schema (unknown parameters are errors, so typos do not pass silently). */
export function parseQuery<S extends z.ZodType>(req: Request, schema: S): z.output<S> {
  const r = schema.safeParse(req.query);
  if (!r.success) throw fromZod(r.error);
  return r.data;
}

/** Exclusive upper bound for an inclusive `to` day. */
export const dayAfter = (d: Date): Date => new Date(d.getTime() + DAY_MS);
