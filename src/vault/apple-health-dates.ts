/**
 * Apple Health export timestamps: `yyyy-MM-dd HH:mm:ss ±HHmm` (space, no colon in offset).
 */
import { normalizeInstant } from "../contracts/time.js";

/** `yyyy-MM-dd HH:mm:ss ±HHmm` — space before the offset, no colon in the offset. */
const APPLE_DATE =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-])(\d{2})(\d{2})$/;

/** Parse an Apple Health `startDate` / `endDate` into canonical UTC, or undefined. */
export function parseAppleHealthDate(value: string): string | undefined {
  const m = APPLE_DATE.exec(value);
  if (!m) return undefined;
  const [, day, time, sign, hh, mm] = m;
  return normalizeInstant(`${day}T${time}${sign}${hh}:${mm}`);
}
