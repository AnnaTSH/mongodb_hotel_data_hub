# Metric definitions

One definition per KPI. Code: [src/metrics/dailyMetrics.ts](../src/metrics/dailyMetrics.ts) (daily_metrics) and
[src/metrics/breakdowns.ts](../src/metrics/breakdowns.ts) (distributions, cancellation, channel mix).
All money is integer cents (D-money); ratios are stored as numbers, ADR/RevPAR as rounded cents.

| KPI                    | Definition                                                                                                                            | Stored as                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Rooms sold             | Reservation-nights with status `confirmed`, `started` or `processed`. `cancelled` (incl. no-shows, D8) is excluded.                   | `roomsSold`                            |
| Rooms available        | Sum of `room_categories.roomsAvailable` of the property (constant inventory, D20).                                                    | `roomsAvailable` (null if none)        |
| Room net revenue       | Sum of `nightly[].net`: room revenue net of tax, extras excluded.                                                                     | `roomNet` (cents)                      |
| Occupancy              | `roomsSold / roomsAvailable`, 4 decimals. Channel rows use the property inventory, so channel occupancies add up to `all`.            | `occupancy`                            |
| ADR                    | `roomNet / roomsSold`, rounded cents. `null` when nothing sold or the date is maturing.                                               | `adr`                                  |
| RevPAR                 | `roomNet / roomsAvailable`, rounded cents. `null` if no inventory or maturing. Equals ADR x occupancy.                                | `revpar`                               |
| ADR 7-day average      | Mean of `adr` over the 7 calendar days ending at the day (per property and channel), ignoring null days.                              | `adr7d`                                |
| Running room revenue   | Cumulative `roomNet` per property and channel, ordered by stay date.                                                                  | `roomNetRunning`                       |
| Cancellation rate      | `cancelled / created`, grouped by **booking month** (`bookedAt`). Created = all reservations booked that month.                       | `reservationBreakdowns().cancellation` |
| Channel mix            | Share of rooms sold and of room revenue per channel over a stay-date range, from the channel rows of `daily_metrics`.                 | `channelMix()`                         |
| Lead time, stay length | Distribution of sold reservations over buckets (`$bucket`): lead time 0, 1-2, 3-6 days ... 6+ months; 1, 2, 3, 4-7, 8-14, 15+ nights. | `reservationBreakdowns()`              |
| Pickup (N days)        | Not part of M4. See M5.                                                                                                               |                                        |

## Grain and the `all` row

`daily_metrics` has one document per (`propertyId`, `stayDate`, `channel`), `_id = propertyId|yyyy-mm-dd|channel`.
Channel is `direct`, `booking_com`, `expedia`, or `all` (the property total of that day). Do not sum across channels
by hand for ADR (it is not additive); read the `all` row. A day with no sold rooms has no document.

## Maturing stay dates (late data rule)

A stay date is **maturing** while `asOf - stayDate < 7 days` (also true for every future date): late cancellations
can still arrive (the generator injects them), so the final ADR/RevPAR is unknown. These rows have
`maturing: true` and `adr`, `revpar`, `adr7d` = `null`, not 0. The counts (`roomsSold`, `roomNet`, `occupancy`)
stay numeric because they are what is on the books today. `asOf` is a parameter (default 2026-12-20, D6), never `now()`.

## Aggregation operators used (SPEC 6.3)

| Operator                   | Where                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------- |
| `$match`                   | sold statuses (first stage, index friendly); date and property filters in breakdowns   |
| `$unwind`                  | `nightly[]` into room-nights; the fan-out of channel rows + `all` row                  |
| `$group`                   | rooms and revenue per property/night/channel, then per property/night; channel mix     |
| `$lookup`                  | inventory from `room_categories` (sub-pipeline groups by property)                     |
| `$addFields` / `$project`  | keys, ratios, final shape                                                              |
| `$dateTrunc` / `$dateDiff` | night to midnight UTC; maturing test; booking month                                    |
| `$cond` / `$switch`        | null-safe ratios; bucket labels                                                        |
| `$bucket`                  | lead-time and length-of-stay distributions                                             |
| `$facet`                   | three breakdowns from one scan of the filtered reservations                            |
| `$setWindowFields`         | running revenue and 7-day ADR average (partitioned); channel-mix totals (whole result) |
| `$merge`                   | materialise into `daily_metrics`, keyed by `_id`                                       |

## Measured performance (seed 42, 36,290 reservations, 87,004 sold room-nights)

- `npm run metrics`: **0.7 s** for the full rebuild (5,551 rows). Target: under 30 s.
- Explain summaries: [docs/explain/m4-metrics.md](explain/m4-metrics.md).
  - The rebuild reads the whole collection (COLLSCAN): about 85% of reservations are sold, so an index would not skip much.
    `idx_sold_by_checkin` serves range queries on sold stays (for example `status: "confirmed"` ranges), not the full rebuild.
  - The breakdowns use `idx_property_checkin_status` (1,184 keys, 1,184 docs, 1,184 returned for one property-month).
  - Reading the daily series or the channel mix of one property-month uses `uniq_property_date_channel` and examines
    only that range.

## Verification

- Hand-computed fixture in [test/metrics.test.ts](../test/metrics.test.ts) (values in the file header).
- On seed 42: sum of `all` rows = sum of channel rows = rooms and revenue computed straight from `reservations`
  (87,004 nights, 1,215,635,001 cents); no occupancy above 1; a second run gives an identical collection hash.

## Pickup (M5)

- **On the books** for stay date X at snapshot S = sold room-nights for X from reservations booked on or before S and not cancelled on or before S. Revenue = room net in integer cents (extras excluded, like `daily_metrics`).
- **Pickup(N)** at snapshot S for stay date X = on the books at S minus on the books at S - N days (rooms and revenue). Negative when cancellations outweigh new bookings. `null` when the baseline has no row for X.
- **Horizon:** 90 days (`--horizon`). Snapshot S covers stay dates S .. S + 89 (tonight included).
- **Build:** `npm run pickup -- [--from] [--to] [--horizon]` (default: the 30 days ending at asOf). Pipeline: `src/pickup/snapshots.ts`; read: `src/pickup/pickup.ts` (`readPickup`, for `/metrics/pickup` in M6).
- **Operators:** `$match`, `$unwind`, `$project`, `$unionWith`, `$group`, `$densify`, `$dateDiff`, `$merge` (build); `$match` with `$in`, `$group` + `$cond`, `$sort` (read).
- **Measured (seed 42):** 30 snapshot days, 8,100 rows (3 properties x 90 days x 30), **1.3 s**. Explain: [docs/explain/m5-pickup.md](explain/m5-pickup.md): reading pickup for 30 stay dates of one property examines 60 docs through `uniq_property_stay_snapshot`; the pace of one stay date reads 30 keys for 30 rows.
- **Verification:** hand-computed fixture in [test/pickup.test.ts](../test/pickup.test.ts); on seed 42 the snapshot of the last day equals `daily_metrics` for all 270 stay dates, every stay date in the horizon has 30 snapshots, and a second run gives an identical collection hash.
