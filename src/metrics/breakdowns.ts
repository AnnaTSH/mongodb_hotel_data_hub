import type { Db, Document } from 'mongodb';
import { SOLD_STATUSES } from './types.js';

/** Check-in range [from, to) and an optional property. Same filter shape the API will take (M6). */
export interface BreakdownFilter {
  propertyId?: string;
  from: Date;
  to: Date;
}

export interface BucketRow {
  /** Lower bound of the bucket (the $bucket _id), or 'other' for values outside the boundaries. */
  from: number | 'other';
  label: string;
  reservations: number;
  roomNights: number;
}

export interface CancellationRow {
  /** First day of the booking month (UTC). */
  bookingMonth: Date;
  created: number;
  cancelled: number;
  /** cancelled / created, 4 decimals. */
  cancellationRate: number;
}

export interface Breakdowns {
  leadTime: BucketRow[];
  lengthOfStay: BucketRow[];
  cancellation: CancellationRow[];
}

export interface ChannelMixRow {
  channel: string;
  roomsSold: number;
  roomNet: number;
  roomShare: number;
  revenueShare: number;
}

const LEAD_TIME_BOUNDARIES = [0, 1, 3, 7, 14, 30, 60, 90, 180, 100_000];
const LOS_BOUNDARIES = [1, 2, 3, 4, 8, 15, 100_000];

/** Label for a bucket from its lower bound, using $switch (first matching case wins). */
const labelBy = (cases: [number, string][]): Document => ({
  $switch: {
    branches: cases.map(([from, label]) => ({
      case: { $eq: ['$_id', from] },
      then: label,
    })),
    default: 'other',
  },
});

/** A $bucket over `field` for sold reservations; output counts reservations and room nights. */
const bucketBranch = (
  field: string,
  boundaries: number[],
  labels: [number, string][],
): Document[] => [
  // Only sold stays count; cancelled ones would inflate the distribution.
  { $match: { status: { $in: [...SOLD_STATUSES] } } },
  // Count reservations per bucket. `default` catches anything outside the boundaries (bad data)
  // instead of failing the whole $facet.
  {
    $bucket: {
      groupBy: field,
      boundaries,
      default: 'other',
      output: { reservations: { $sum: 1 }, roomNights: { $sum: '$nights' } },
    },
  },
  { $addFields: { label: labelBy(labels) } },
];

/**
 * Lead-time and length-of-stay distributions and the monthly cancellation rate, in ONE query ($facet):
 * the $match on check-in range runs once and every branch reads its result.
 */
export function breakdownsPipeline(f: BreakdownFilter): Document[] {
  return [
    // Equality on property first, then the check-in range: idx_property_checkin_status.
    {
      $match: {
        ...(f.propertyId ? { propertyId: f.propertyId } : {}),
        checkIn: { $gte: f.from, $lt: f.to },
      },
    },
    {
      $facet: {
        leadTime: bucketBranch('$leadTimeDays', LEAD_TIME_BOUNDARIES, [
          [0, 'same day'],
          [1, '1-2 days'],
          [3, '3-6 days'],
          [7, '1-2 weeks'],
          [14, '2-4 weeks'],
          [30, '1-2 months'],
          [60, '2-3 months'],
          [90, '3-6 months'],
          [180, '6+ months'],
        ]),
        lengthOfStay: bucketBranch('$nights', LOS_BOUNDARIES, [
          [1, '1 night'],
          [2, '2 nights'],
          [3, '3 nights'],
          [4, '4-7 nights'],
          [8, '8-14 nights'],
          [15, '15+ nights'],
        ]),
        cancellation: [
          // Created = every reservation booked in that month; cancelled = those now cancelled.
          {
            $group: {
              _id: { $dateTrunc: { date: '$bookedAt', unit: 'month', timezone: 'UTC' } },
              created: { $sum: 1 },
              cancelled: { $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] } },
            },
          },
          { $sort: { _id: 1 } },
          {
            $project: {
              _id: 0,
              bookingMonth: '$_id',
              created: 1,
              cancelled: 1,
              cancellationRate: { $round: [{ $divide: ['$cancelled', '$created'] }, 4] },
            },
          },
        ],
      },
    },
  ];
}

export async function reservationBreakdowns(db: Db, f: BreakdownFilter): Promise<Breakdowns> {
  const out = await db.collection('reservations').aggregate<Document>(breakdownsPipeline(f)).next();
  const toRows = (docs: Document[] = []): BucketRow[] =>
    docs.map((d) => ({
      from: d._id as number | 'other',
      label: d.label as string,
      reservations: d.reservations as number,
      roomNights: d.roomNights as number,
    }));
  return {
    leadTime: toRows(out?.leadTime),
    lengthOfStay: toRows(out?.lengthOfStay),
    cancellation: (out?.cancellation ?? []) as CancellationRow[],
  };
}

/** Share of rooms sold and room revenue by channel, read from the materialised daily_metrics. */
export function channelMixPipeline(f: BreakdownFilter): Document[] {
  return [
    // Channel rows only: the 'all' row would double count. Uses uniq_property_date_channel.
    {
      $match: {
        ...(f.propertyId ? { propertyId: f.propertyId } : {}),
        channel: { $ne: 'all' },
        stayDate: { $gte: f.from, $lt: f.to },
      },
    },
    {
      $group: {
        _id: '$channel',
        roomsSold: { $sum: '$roomsSold' },
        roomNet: { $sum: '$roomNet' },
      },
    },
    // Totals across all channels without collapsing the rows: a window over the whole result.
    {
      $setWindowFields: {
        output: {
          totalRooms: { $sum: '$roomsSold', window: { documents: ['unbounded', 'unbounded'] } },
          totalNet: { $sum: '$roomNet', window: { documents: ['unbounded', 'unbounded'] } },
        },
      },
    },
    {
      $project: {
        _id: 0,
        channel: '$_id',
        roomsSold: 1,
        roomNet: 1,
        roomShare: { $round: [{ $divide: ['$roomsSold', '$totalRooms'] }, 4] },
        revenueShare: { $round: [{ $divide: ['$roomNet', '$totalNet'] }, 4] },
      },
    },
    { $sort: { roomsSold: -1, channel: 1 } },
  ];
}

export async function channelMix(db: Db, f: BreakdownFilter): Promise<ChannelMixRow[]> {
  return db.collection('daily_metrics').aggregate<ChannelMixRow>(channelMixPipeline(f)).toArray();
}
