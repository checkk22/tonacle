/**
 * Reserved vault `source` for Apple Health admin import.
 * CSV, HTTP `/ingest`, and MQTT subscription config must refuse it so a raw
 * point cannot share an import key with a later derived daily total.
 */
export const RESERVED_APPLE_HEALTH_SOURCE = "apple-health" as const;

export function isReservedAppleHealthSource(source: string): boolean {
  return source === RESERVED_APPLE_HEALTH_SOURCE;
}
