import {
  INGEST_CONFLICT_LIMIT,
  INGEST_CONFLICT_WINDOW_MS,
} from "../contracts/ingest.js";

type ConflictBucket = {
  /** Hit timestamps (ms) inside the current rolling window. */
  times: number[];
  /** True after the exceedance for this window has been audited once. */
  rateLimitAudited: boolean;
};

/**
 * In-memory conflict-hit counter keyed by `(domain, source)`.
 * A process restart clears every bucket (documented in README) — there is no
 * durable quota state. Multiple ingest tokens for the same source share one
 * bucket.
 */
const buckets = new Map<string, ConflictBucket>();

export function ingestConflictBucketKey(domain: string, source: string): string {
  return `${domain}\0${source}`;
}

function prune(bucket: ConflictBucket, now: number): void {
  const floor = now - INGEST_CONFLICT_WINDOW_MS;
  bucket.times = bucket.times.filter((t) => t >= floor);
  if (bucket.times.length <= INGEST_CONFLICT_LIMIT) {
    bucket.rateLimitAudited = false;
  }
}

function bucketFor(domain: string, source: string): ConflictBucket {
  const key = ingestConflictBucketKey(domain, source);
  let b = buckets.get(key);
  if (!b) {
    b = { times: [], rateLimitAudited: false };
    buckets.set(key, b);
  }
  return b;
}

/** Whether this (domain, source) is blocked until older hits age out. */
export function isIngestConflictRateLimited(
  domain: string,
  source: string,
  now = Date.now(),
): boolean {
  const b = bucketFor(domain, source);
  prune(b, now);
  return b.times.length > INGEST_CONFLICT_LIMIT;
}

/**
 * Record `hits` existing-key touches from one rejected batch. Returns whether
 * the caller should emit the once-per-window rate-limit audit.
 */
export function noteIngestConflictHits(
  domain: string,
  source: string,
  hits: number,
  now = Date.now(),
): { limited: boolean; auditRateLimit: boolean; count: number } {
  const b = bucketFor(domain, source);
  prune(b, now);
  const n = Math.max(0, hits);
  for (let i = 0; i < n; i++) {
    b.times.push(now);
  }
  const count = b.times.length;
  const limited = count > INGEST_CONFLICT_LIMIT;
  let auditRateLimit = false;
  if (limited && !b.rateLimitAudited) {
    b.rateLimitAudited = true;
    auditRateLimit = true;
  }
  return { limited, auditRateLimit, count };
}

/** Test-only: drop all in-memory counters. */
export function resetIngestConflictLimitsForTests(): void {
  buckets.clear();
}
