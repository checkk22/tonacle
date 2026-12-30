/**
 * Reserved vault `source` for Apple Health admin import.
 * CSV, HTTP `/ingest`, and MQTT subscription config must refuse it so a raw
 * point cannot share an import key with a later derived daily total.
 */
export const RESERVED_APPLE_HEALTH_SOURCE = "apple-health" as const;

/** Allowed source alphabet after NFKC + trim + lowercase. */
export const SOURCE_NAME_RE = /^[a-z0-9._-]+$/;

export const MAX_SOURCE_NAME_LENGTH = 128;

/**
 * Canonical source form: Unicode NFKC, trim, lowercase.
 * Returns undefined when the result is empty, too long, or outside
 * `[a-z0-9._-]`.
 */
export function normalizeSourceName(source: string): string | undefined {
  const normalized = source.normalize("NFKC").trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > MAX_SOURCE_NAME_LENGTH) {
    return undefined;
  }
  if (!SOURCE_NAME_RE.test(normalized)) return undefined;
  return normalized;
}

/**
 * Lookalikes of the reserved source after dropping `.`, `_` and `-`
 * (`apple-health`, `apple_health`, `apple.health`, `applehealth`).
 */
export function isReservedAppleHealthSource(source: string): boolean {
  const canonical = normalizeSourceName(source);
  if (canonical === undefined) return false;
  return canonical.replace(/[._-]/g, "") === "applehealth";
}

/** True when `source` is already exactly its normalized form. */
export function sourceIsCanonical(source: string): boolean {
  return normalizeSourceName(source) === source;
}
