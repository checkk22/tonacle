/**
 * Sole JSON.parse catch site in harness/lib.
 * Callers that must tolerate non-JSON bodies use tryParseJson; others let
 * JSON.parse throw.
 */
export function tryParseJson(
  text: string,
): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}
