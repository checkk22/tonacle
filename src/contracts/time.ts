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
  return /^\d{4}-/.test(utc) ? utc : undefined;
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
 */
export function nextUtcMondayMidnight(isoCanonical: string): string {
  const d = new Date(isoCanonical);
  const utcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const day = new Date(utcMidnight).getUTCDay();
  const addDays = day === 1 ? 7 : day === 0 ? 1 : 8 - day;
  return new Date(utcMidnight + addDays * 86_400_000).toISOString();
}
