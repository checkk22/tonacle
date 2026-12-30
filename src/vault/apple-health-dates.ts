/**
 * Apple Health export timestamps: `yyyy-MM-dd HH:mm:ss ±HHmm` (space, no colon in offset).
 */
import { normalizeInstant } from "../contracts/time.js";

/** `yyyy-MM-dd HH:mm:ss ±HHmm` — space before the offset, no colon in the offset. */
const APPLE_DATE =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-])(\d{2})(\d{2})$/;

export type AppleInstant = {
  /** Canonical UTC instant. */
  readonly utc: string;
  /** Local calendar day from the wall-clock date in the export (`YYYY-MM-DD`). */
  readonly localDay: string;
};

/** Parse an Apple Health `startDate` / `endDate` / `ExportDate`. */
export function parseAppleHealthInstant(value: string): AppleInstant | undefined {
  const m = APPLE_DATE.exec(value);
  if (!m) return undefined;
  const day = m[1];
  const time = m[2];
  const sign = m[3];
  const hh = m[4];
  const mm = m[5];
  if (
    day === undefined ||
    time === undefined ||
    sign === undefined ||
    hh === undefined ||
    mm === undefined
  ) {
    return undefined;
  }
  const utc = normalizeInstant(`${day}T${time}${sign}${hh}:${mm}`);
  if (utc === undefined) return undefined;
  return { utc, localDay: day };
}

/** Parse to canonical UTC only (legacy helper). */
export function parseAppleHealthDate(value: string): string | undefined {
  return parseAppleHealthInstant(value)?.utc;
}

/**
 * Canonical `occurred_at` for a derived daily (or nightly) point.
 *
 * Noon UTC of the local calendar day is unique per day and lands on that UTC
 * calendar date, so ISO-week bucketing follows the local day without DST
 * midnight edges. Midnight local converted to UTC can fall on the previous UTC
 * day; noon UTC does not.
 */
export function dailyOccurredAt(localDay: string): string {
  return `${localDay}T12:00:00.000Z`;
}

/**
 * Current UTC calendar day as `YYYY-MM-DD`.
 * Adapter-only: rollup / import logic takes an injected day string and never
 * calls this (or `Date.now`) itself.
 */
export function utcTodayDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Closed-day cutoff: `min(exportLocalDay, todayUtcDay)`, or today when ExportDate is absent. */
export function closedDayCutoff(
  exportLocalDay: string | undefined,
  todayUtcDay: string,
): string {
  if (exportLocalDay !== undefined && exportLocalDay < todayUtcDay) {
    return exportLocalDay;
  }
  return todayUtcDay;
}
