import { z } from "zod";

/** ISO-8601 with timezone; rejects `"never"` and non-dates. */
export const iso8601ExpiresAt = z
  .string()
  .refine((value) => value !== "never", {
    message: 'expires_at "never" is rejected',
  })
  .refine(
    (value) =>
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(
        value,
      ),
    { message: "expires_at must be ISO-8601 with timezone" },
  )
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: "expires_at must be a valid datetime",
  });

/**
 * Strict ISO-8601 instant with timezone → canonical UTC (`…sssZ`), or undefined.
 * Rejects impossible calendar dates and precision finer than a millisecond.
 */
export function normalizeInstant(value: string): string | undefined {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!m) return undefined;
  const local = Date.parse(`${m[1]}Z`);
  // Date.parse rolls 02-30 and 24:00 over; a round trip catches that.
  if (Number.isNaN(local) || new Date(local).toISOString().slice(0, 19) !== m[1]) return undefined;
  const utc = new Date(Date.parse(value)).toISOString();
  if (!/^\d{4}-/.test(utc)) return undefined;
  const year = Number(utc.slice(0, 4));
  if (year < 1 || year > 9999) return undefined;
  return utc;
}

/**
 * True iff `iso` is already canonical UTC Monday midnight (`…T00:00:00.000Z`).
 * Mid-week `not_before` would otherwise let two tokens isolate a day-sized slice.
 */
export function isUtcMondayMidnight(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/.test(iso)) return false;
  return new Date(iso).getUTCDay() === 1;
}

/**
 * Strictly later Monday 00:00:00.000 UTC. Never the previous Monday: that would
 * widen access. A Monday that is not midnight maps to the following week.
 * Years outside 0001–9999, or a next Monday past 9999, yield undefined.
 */
export function nextUtcMondayMidnight(isoCanonical: string): string | undefined {
  const src = new Date(isoCanonical);
  const year = src.getUTCFullYear();
  if (year < 1 || year > 9999) return undefined;
  const midnight = new Date(0);
  midnight.setUTCFullYear(year, src.getUTCMonth(), src.getUTCDate());
  midnight.setUTCHours(0, 0, 0, 0);
  const day = midnight.getUTCDay();
  const addDays = day === 1 ? 7 : day === 0 ? 1 : 8 - day;
  const next = new Date(midnight.getTime());
  next.setUTCDate(midnight.getUTCDate() + addDays);
  const nextYear = next.getUTCFullYear();
  if (nextYear < 1 || nextYear > 9999) return undefined;
  const iso = next.toISOString();
  return /^\d{4}-/.test(iso) ? iso : undefined;
}

/**
 * Monday 00:00:00.000 UTC of the ISO week that contains `date`.
 * Used as the exclusive upper bound when a sliding window has no `not_after`.
 */
export function utcMondayOfIsoWeekContaining(date: Date): string {
  const midnight = new Date(0);
  midnight.setUTCFullYear(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  midnight.setUTCHours(0, 0, 0, 0);
  const day = midnight.getUTCDay();
  const back = day === 0 ? 6 : day - 1;
  midnight.setUTCDate(midnight.getUTCDate() - back);
  return midnight.toISOString();
}

/**
 * Shift a canonical Monday midnight by `weeks` ISO weeks (negative = earlier).
 * Input must already be Monday 00:00:00.000 UTC.
 */
export function shiftUtcMondays(mondayIso: string, weeks: number): string {
  const d = new Date(mondayIso);
  d.setUTCDate(d.getUTCDate() + weeks * 7);
  return d.toISOString();
}
