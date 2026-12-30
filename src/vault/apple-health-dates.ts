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
  /** Minutes east of UTC (e.g. -480 for `-0800`). */
  readonly utcOffsetMinutes: number;
};

/** ±14:00 — ExportDate offsets outside this range are refused. */
export const MAX_EXPORT_DATE_OFFSET_MINUTES = 14 * 60;

/** Clock skew allowed when accepting an ExportDate (`now + 5 min`). */
export const EXPORT_DATE_FUTURE_SLACK_MS = 5 * 60 * 1000;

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
  const utcOffsetMinutes =
    (sign === "-" ? -1 : 1) * (Number(hh) * 60 + Number(mm));
  return { utc, localDay: day, utcOffsetMinutes };
}

/**
 * Parse ExportDate and refuse offsets outside ±14:00.
 * Sample `startDate` / `endDate` keep the generic parser.
 */
export function parseAppleHealthExportDate(value: string): AppleInstant | undefined {
  const parsed = parseAppleHealthInstant(value);
  if (parsed === undefined) return undefined;
  if (Math.abs(parsed.utcOffsetMinutes) > MAX_EXPORT_DATE_OFFSET_MINUTES) {
    return undefined;
  }
  return parsed;
}

/** True when ExportDate is strictly after `now + 5 min`. */
export function exportDateIsFuture(exportAt: string, now: Date): boolean {
  return Date.parse(exportAt) > now.getTime() + EXPORT_DATE_FUTURE_SLACK_MS;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Wall clock `yyyy-MM-dd HH:mm:ss ±HHMM` for an instant and an offset east of UTC. */
export function formatOffsetClock(instant: Date, offsetMinutes: number): string {
  const shifted = new Date(instant.getTime() + offsetMinutes * 60_000);
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return (
    `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}` +
    ` ${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}:${pad2(shifted.getUTCSeconds())}` +
    ` ${sign}${pad2(Math.floor(abs / 60))}${pad2(abs % 60)}`
  );
}

/** Server clock in the process local timezone, with that zone's offset. */
export function formatServerClock(now: Date): string {
  return formatOffsetClock(now, -now.getTimezoneOffset());
}

export function futureExportDateMessage(exportClock: string, now: Date): string {
  return `ExportDate is in the future: export ${exportClock}, server ${formatServerClock(now)}`;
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

/** Closed-day calendar ceiling: `min(exportLocalDay, todayUtcDay)`. */
export function closedDayCutoff(exportLocalDay: string, todayUtcDay: string): string {
  return exportLocalDay < todayUtcDay ? exportLocalDay : todayUtcDay;
}

/** Previous UTC calendar day (`YYYY-MM-DD`). */
export function dayBeforeUtc(day: string): string {
  const parts = day.split("-");
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

/**
 * Exclusive end of a local calendar day as a canonical UTC instant.
 * Local midnight of the next day in a zone with `utcOffsetMinutes` east of UTC.
 */
export function localDayEndUtc(localDay: string, utcOffsetMinutes: number): string {
  const parts = localDay.split("-");
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  const nextLocalMidnightUtcMs =
    Date.UTC(y, m - 1, d + 1, 0, 0, 0) - utcOffsetMinutes * 60_000;
  return new Date(nextLocalMidnightUtcMs).toISOString();
}
