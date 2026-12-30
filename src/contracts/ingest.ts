/** HTTP `/ingest` conflict audit + in-memory rate limit (resets on process restart). */

export const INGEST_CONFLICT_AUDIT_PREFIX = "ingest:conflict:" as const;
export const INGEST_CONFLICT_RATE_LIMITED_AUDIT_PREFIX =
  "ingest:conflict_rate_limited:" as const;

/** Max data conflicts per ingest token inside one rolling window before 429. */
export const INGEST_CONFLICT_LIMIT = 10;
/** Rolling window for conflict counting (1 hour). */
export const INGEST_CONFLICT_WINDOW_MS = 60 * 60 * 1000;

export function ingestConflictAuditId(tokenId: string): string {
  return `${INGEST_CONFLICT_AUDIT_PREFIX}${tokenId}`;
}

export function ingestConflictRateLimitedAuditId(
  domain: string,
  source: string,
  count: number,
): string {
  return `${INGEST_CONFLICT_RATE_LIMITED_AUDIT_PREFIX}${domain}:${source}:n=${count}`;
}
