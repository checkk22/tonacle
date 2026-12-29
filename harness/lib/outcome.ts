/**
 * Sole synchronous error-capture site in harness/lib.
 * Reserved for probes whose failure is an expected observation: decoding an
 * optional JSON body and trying to open a database. Never exported to scenarios.
 */
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

export function probeOutcome<T>(probe: () => T): Outcome<T> {
  try {
    return { ok: true, value: probe() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function tryParseJson(text: string): Outcome<unknown> {
  return probeOutcome(() => JSON.parse(text) as unknown);
}
