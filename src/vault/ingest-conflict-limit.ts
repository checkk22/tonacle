import {
  INGEST_CONFLICT_LIMIT,
  INGEST_CONFLICT_WINDOW_MS,
} from "../contracts/ingest.js";
import { escapeMqttTopicForStderr } from "./mqtt-stderr.js";

type ConflictBucket = {
  /** Hit timestamps (ms) inside the current rolling window. */
  times: number[];
  /** True after the exceedance for this window has been audited once. */
  rateLimitAudited: boolean;
  /** True after the first 429 of this window has been audited. */
  first429Audited: boolean;
};

/**
 * In-memory conflict-hit counter keyed by `(domain, source)`.
 * A process restart clears every bucket (documented in README) — there is no
 * durable quota state. Multiple ingest tokens for the same source share one
 * bucket. MQTT writes for the same source share the same block.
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
    bucket.first429Audited = false;
  }
}

function bucketFor(domain: string, source: string): ConflictBucket {
  const key = ingestConflictBucketKey(domain, source);
  let b = buckets.get(key);
  if (!b) {
    b = { times: [], rateLimitAudited: false, first429Audited: false };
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
 * Seconds until the rolling window drops back to the conflict limit.
 * At least 1 while blocked.
 */
export function ingestConflictRetryAfterSec(
  domain: string,
  source: string,
  now = Date.now(),
): number {
  const b = bucketFor(domain, source);
  prune(b, now);
  if (b.times.length <= INGEST_CONFLICT_LIMIT) return 1;
  const sorted = [...b.times].sort((a, b) => a - b);
  const expireIndex = sorted.length - INGEST_CONFLICT_LIMIT - 1;
  const hit = sorted[expireIndex];
  if (hit === undefined) return 1;
  const ms = hit + INGEST_CONFLICT_WINDOW_MS - now;
  return Math.max(1, Math.ceil(ms / 1000));
}

/** ISO UTC instant when the current block ends. */
export function ingestConflictWindowEndIso(
  domain: string,
  source: string,
  now = Date.now(),
): string {
  const sec = ingestConflictRetryAfterSec(domain, source, now);
  return new Date(now + sec * 1000).toISOString();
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

/**
 * First 429 of the current window for `(domain, source)` should be audited.
 * Subsequent 429s in the same window return false.
 */
export function noteFirst429Audit(
  domain: string,
  source: string,
  now = Date.now(),
): { audit: boolean; count: number; retryAfterSec: number; windowEndIso: string } {
  const b = bucketFor(domain, source);
  prune(b, now);
  const retryAfterSec = ingestConflictRetryAfterSec(domain, source, now);
  const windowEndIso = ingestConflictWindowEndIso(domain, source, now);
  if (b.times.length <= INGEST_CONFLICT_LIMIT) {
    return { audit: false, count: b.times.length, retryAfterSec, windowEndIso };
  }
  if (b.first429Audited) {
    return { audit: false, count: b.times.length, retryAfterSec, windowEndIso };
  }
  b.first429Audited = true;
  b.rateLimitAudited = true;
  return { audit: true, count: b.times.length, retryAfterSec, windowEndIso };
}

/** Test-only: drop all in-memory counters. */
export function resetIngestConflictLimitsForTests(): void {
  buckets.clear();
}

const blockStderrLogged = new Set<string>();
let blockStderrWindowStart = Date.now();
const BLOCK_STDERR_WINDOW_MS = 60_000;

/** One stderr line per (domain, source) per 60s window when a block trips. */
export function noteConflictBlockStderr(
  domain: string,
  source: string,
  windowEndIso: string,
  now = Date.now(),
  write: (line: string) => void = (line) => {
    process.stderr.write(line);
  },
): void {
  if (now - blockStderrWindowStart >= BLOCK_STDERR_WINDOW_MS) {
    blockStderrWindowStart = now;
    blockStderrLogged.clear();
  }
  const key = ingestConflictBucketKey(domain, source);
  if (blockStderrLogged.has(key)) return;
  blockStderrLogged.add(key);
  write(
    `ingest conflict block domain=${escapeMqttTopicForStderr(domain)} source=${escapeMqttTopicForStderr(source)} until=${windowEndIso}\n`,
  );
}

export function resetConflictBlockStderrForTests(): void {
  blockStderrLogged.clear();
  blockStderrWindowStart = Date.now();
}
