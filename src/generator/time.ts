// Small UTC time helpers. All generator time is epoch milliseconds in UTC.
export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/** ISO-8601 UTC without milliseconds, e.g. 2026-03-02T10:15:00Z (matches the SPEC payloads). */
export const isoUtc = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');

/** UTC calendar date, e.g. 2026-03-02. */
export const dateStr = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export const parseDate = (s: string): number => Date.parse(`${s}T00:00:00Z`);

export const addDays = (date: string, n: number): string => dateStr(parseDate(date) + n * DAY);

/** Round down to a whole minute so timestamps never carry stray seconds/milliseconds. */
export const wholeMinute = (ms: number): number => Math.floor(ms / MINUTE) * MINUTE;

/** Local wall-clock time with a fixed-hour offset, e.g. 2026-03-02T11:15:00+01:00. */
export function localIso(ms: number, offsetHours: number): string {
  const sign = offsetHours >= 0 ? '+' : '-';
  const hh = String(Math.abs(offsetHours)).padStart(2, '0');
  return `${new Date(ms + offsetHours * HOUR).toISOString().slice(0, 19)}${sign}${hh}:00`;
}
