import { z } from 'zod';

export type SourceName = 'pms' | 'channel' | 'rates';

const isoUtc = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, 'expected ISO UTC timestamp');
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');

// "Minimal" checks only (SPEC 6.1): enough to keep structurally broken records out of raw.
// looseObject keeps unknown fields, and optional fields stay optional, so schema drift
// (new/renamed fields) and a missing pmsConfirmationNumber are NOT rejected here; M7 reports them.
const Pms = z
  .looseObject({
    id: z.string().min(1),
    propertyId: z.string().min(1),
    state: z.enum(['Confirmed', 'Started', 'Processed', 'Canceled']),
    createdUtc: isoUtc,
    updatedUtc: isoUtc,
    startUtc: isoUtc,
    endUtc: isoUtc,
    adults: z.number(),
    items: z.array(
      z.looseObject({
        type: z.string(),
        date: day,
        net: z.int(),
        tax: z.int(),
        currency: z.string(),
      }),
    ),
  })
  .refine((p) => typeof p.roomCategoryId === 'string' || typeof p.categoryId === 'string', {
    message: 'roomCategoryId (or renamed categoryId) is required',
    path: ['roomCategoryId'],
  });

const Channel = z.looseObject({
  bookingRef: z.string().min(1),
  status: z.string(),
  checkIn: day,
  checkOut: day,
  totalPrice: z.looseObject({ amount: z.number(), currency: z.string() }),
});

const Rates = z.looseObject({
  date: day,
  propertyId: z.string().min(1),
  roomCategory: z.string().min(1),
  publishedRate: z.number(),
  roomsAvailable: z.int(),
});

export type Validation = { ok: true; sourceId: string } | { ok: false; reason: string };

/** Validate one payload and derive its natural key (`sourceId`). */
export function validate(source: SourceName, payload: unknown): Validation {
  const schema = source === 'pms' ? Pms : source === 'channel' ? Channel : Rates;
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      reason: `${issue?.path.join('.') || '(root)'}: ${issue?.message ?? 'invalid'}`,
    };
  }
  const p = parsed.data as Record<string, unknown>;
  const sourceId =
    source === 'pms'
      ? String(p.id)
      : source === 'channel'
        ? String(p.bookingRef)
        : `${String(p.date)}|${String(p.propertyId)}|${String(p.roomCategory)}`;
  return { ok: true, sourceId };
}

export const Envelope = z.object({
  batchDate: day,
  payload: z.record(z.string(), z.unknown()),
});
