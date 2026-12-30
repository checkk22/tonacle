/** Mirror of product `normalizeSourceName` for the fixture vault. */
export const RESERVED_APPLE_HEALTH_SOURCE = "apple-health";
const SOURCE_NAME_RE = /^[a-z0-9._-]+$/;

export function normalizeSourceName(source: string): string | undefined {
  const normalized = source.normalize("NFKC").trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 128) return undefined;
  if (!SOURCE_NAME_RE.test(normalized)) return undefined;
  return normalized;
}

export function isReservedAppleHealthSource(source: string): boolean {
  const canonical = normalizeSourceName(source);
  if (canonical === undefined) return false;
  return canonical.replace(/[._-]/g, "") === "applehealth";
}

export function sourceIsCanonical(source: string): boolean {
  return normalizeSourceName(source) === source;
}
