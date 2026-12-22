# Metabase (optional)

Goal: show that a business user can self-serve, because the data underneath is already right.
Metabase reads only the **materialised collections** (`daily_metrics`, `pickup_snapshots`, `dq_runs`), never raw data.

## 1. Start it and connect

```bash
npm run demo                                     # builds the hotel_hub_demo database
docker compose --profile metabase up -d          # Metabase on http://localhost:3001 (first start: 1-2 min)
```

Metabase is behind a compose profile so a plain `docker compose up -d` stays light (D26). It bundles a MongoDB driver
(checked: v0.66 registers `:mongo` on start).

1. Open <http://localhost:3001> and create the local admin account (stored only in the `metabase_data` volume).
2. **Add your data** -> **MongoDB**:

| Field           | Value            | Why                                                                                            |
| --------------- | ---------------- | ---------------------------------------------------------------------------------------------- |
| Host            | `mongo`          | the compose service name; inside the Docker network the port is 27017, not the published 27018 |
| Port            | `27017`          |                                                                                                |
| Database name   | `hotel_hub_demo` | what `npm run demo` writes (use `hotel_hub` if you ran the stages by hand)                     |
| User / password | empty            | the dev MongoDB has no auth                                                                    |

3. Wait for the sync, then check **Browse data** shows `daily_metrics`, `pickup_snapshots`, `dq_runs`.

> If Metabase says `AuthenticationFailed`, your browser autofilled the user/password fields with your Metabase admin
> login. Clear both fields (or use a private window), or choose **Paste a connection string** and enter
> `mongodb://mongo:27017/hotel_hub_demo`.

Units to know before charting: **money is integer cents** (divide by 100 in a custom column); `occupancy` is a fraction
(0.82 = 82%); `adr`, `revpar` and `adr7d` are `null` for stay dates in the last 7 days (maturing, D20), and Metabase
leaves nulls out of averages, which is what we want. Always filter `channel = all` unless you chart by channel, or you
double count (the `all` row is the property total).

## 2. Dashboard: "Revenue by month and property"

Built and clicked through in Metabase v0.66. Metabase's query builder is weak on MongoDB (no custom expressions), so
the three questions are **native pipelines** over `daily_metrics`, with a `property` text variable for the dashboard
filter.

1. **New -> SQL/Native query**, pick the MongoDB database and the `daily_metrics` collection, and paste:

```json
[
  { "$match": { "channel": "all", "propertyId": {{property}} } },
  { "$group": {
      "_id": { "month": { "$dateTrunc": { "date": "$stayDate", "unit": "month" } }, "propertyId": "$propertyId" },
      "roomNet": { "$sum": "$roomNet" },
      "roomsSold": { "$sum": "$roomsSold" },
      "roomsAvailable": { "$sum": "$roomsAvailable" }
  } },
  { "$project": {
      "_id": 0,
      "month": "$_id.month",
      "propertyId": "$_id.propertyId",
      "occupancy": { "$round": [{ "$divide": ["$roomsSold", "$roomsAvailable"] }, 3] },
      "adr_eur": { "$round": [{ "$divide": ["$roomNet", { "$multiply": ["$roomsSold", 100] }] }, 2] },
      "revpar_eur": { "$round": [{ "$divide": ["$roomNet", { "$multiply": ["$roomsAvailable", 100] }] }, 2] }
  } },
  { "$sort": { "month": 1, "propertyId": 1 } }
]
```

What the stages do: `$match` keeps `channel = all` (the property total; without it you double count). `$group` sums
per month and property. `$project` divides the sums, which weighs each day by its rooms: averaging the stored daily
`adr` would treat a quiet day like a full one. `/ 100` turns integer cents into euros.

2. **Variable.** Click the `{x}` icon. Set `property` to type **Text**, widget **Dropdown list** with a custom list
   (`prop_bcn_01, Barcelona`, `prop_lis_01, Lisboa`, `prop_vie_01, Vienna`), and a **default value** `prop_bcn_01`
   (otherwise Metabase refuses to run it: "missing required parameters"). Pitfalls hit while building this:
   - Write `{{property}}` **without quotes**. Metabase already quotes a text value for Mongo, and
     `"{{property}}"` becomes `""prop_bcn_01""` (a JSON reader error).
   - A dashboard filter can only connect to a native question through a `{{variable}}`; without one the card says
     "A text variable in this card can only be connected to a text filter".
3. **Visualization.** Line chart, X = `month`, Y = `occupancy`; save as **Occupancy**. Change Y to `adr_eur` and
   **Save as new question** ("ADR"); repeat for `revpar_eur` ("RevPAR"). If one chart prints every date in full,
   set its X-axis scale to **Timeseries** (gear -> Axes).
4. **Dashboard.** New -> Dashboard "Revenue by month and property", add the three questions, add a filter
   **Text or Category**, operator **Is**, one single value, name it "Property", and connect it to the `property`
   variable on each card.

Units: occupancy is a fraction (0.82 = 82%); Metabase has no percent format for a native column, so either leave it or
return `occupancy_pct` (multiply by 100) from the pipeline. The last months (to March 2027) are future stay dates with
few bookings so far, which is why the lines fall at the end.

Screenshot: `docs/img/dashboard-revenue.png`.

## 3. Dashboard: "Pickup, next 30 days" (prospect, not built yet)

Collection `pickup_snapshots` (one row per property, snapshot day and stay date, 90 days ahead).

1. **Pace curve**: filter `snapshotDate` = the latest snapshot day (`2026-12-20` in the demo) and `daysOut` between 0 and
   29; `Sum of roomsOnBooks` by `stayDate`, one series per `propertyId`. Line chart.
2. **Pickup in 7 days** is a difference between two snapshots, so build it with a native query (Metabase can run Mongo
   aggregation pipelines). Or call `GET /metrics/pickup`, which does exactly this (`readPickup`). Sketch:

```json
[
  {
    "$match": {
      "propertyId": "prop_bcn_01",
      "snapshotDate": {
        "$in": [{ "$date": "2026-12-13T00:00:00Z" }, { "$date": "2026-12-20T00:00:00Z" }]
      },
      "daysOut": { "$lt": 30 }
    }
  },
  {
    "$group": {
      "_id": "$stayDate",
      "now": {
        "$sum": {
          "$cond": [
            { "$eq": ["$snapshotDate", { "$date": "2026-12-20T00:00:00Z" }] },
            "$roomsOnBooks",
            0
          ]
        }
      },
      "base": {
        "$sum": {
          "$cond": [
            { "$eq": ["$snapshotDate", { "$date": "2026-12-13T00:00:00Z" }] },
            "$roomsOnBooks",
            0
          ]
        }
      }
    }
  },
  { "$project": { "stayDate": "$_id", "pickup": { "$subtract": ["$now", "$base"] } } },
  { "$sort": { "stayDate": 1 } }
]
```

Screenshot: `docs/img/dashboard-pickup.png`.

## 4. Dashboard: "Data-quality status board" (prospect, not built yet)

Collection `dq_runs`. `observed` is a free-form object per check, so use only `check`, `status`, `ranAt` and `threshold`
in the GUI; open `observed` in the table view for details.

1. **Latest status per check**: table of `check`, `status`, `ranAt`, filtered to the newest `ranAt` (`Max of ranAt`
   as a filter, or `ranAt` = the as-of day). Conditional formatting on `status` (pass green, warn amber, fail red).
2. **Status history**: count of rows by `ranAt: Day` broken out by `status` (stacked bars).

With the demo's defects on, expect `warn` on freshness, completeness, reconciliation, duplicates and schema drift, and
`pass` on the other three. Rerun with `npm run demo -- --defects none` and everything is `pass`.

Screenshot: `docs/img/dashboard-dq.png`.

## Status of this document

Verified end to end: the compose service, the connection to `hotel_hub_demo`, and dashboard 1 (section 2, built in the
UI). Dashboards 2 and 3 (sections 3 and 4) are **prospects**: recipes that were not built or clicked through; expect the same limits (query
builder on MongoDB is basic, so prefer native pipelines with a variable) and adjust names if a menu differs. Add
`dashboard-pickup.png` and `dashboard-dq.png` to `docs/img/` once they are built.
