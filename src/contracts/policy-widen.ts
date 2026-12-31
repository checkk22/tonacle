import type { AggregateGranularity } from "./aggregate.js";
import type { Domain } from "./domain.js";
import {
  policyVisibleBounds,
  type AggregateOnlyPolicy,
  type SlidingWeeksWindow,
} from "./policy.js";
import type { RecordKind } from "./records.js";
import { SENSITIVITY_RANK, type Sensitivity } from "./sensitivity.js";

export type PolicyWidenBoundChange<T> = {
  readonly from: T;
  readonly to: T;
};

export type PolicyWindowWidenDiff = {
  readonly sliding_weeks: PolicyWidenBoundChange<number | null> | null;
  readonly not_before: PolicyWidenBoundChange<string> | null;
  readonly not_after: PolicyWidenBoundChange<string | null> | null;
};

/**
 * Structured widening of an MCP policy. Empty lists and nulls mean that
 * dimension did not widen. `policyWidens` is true iff this object is non-empty.
 *
 * `issuedAt` is the previous token's server-recorded `issued_at` (never a
 * policy field). Expiry renewal is capped at `now + (expires_at - issued_at)`.
 */
export type PolicyWidenDiff = {
  readonly domains: readonly Domain[];
  readonly kinds: readonly RecordKind[];
  readonly fields: readonly string[];
  readonly metrics: readonly string[];
  readonly sensitivity: PolicyWidenBoundChange<Sensitivity> | null;
  readonly granularity: PolicyWidenBoundChange<AggregateGranularity> | null;
  readonly window: PolicyWindowWidenDiff | null;
  readonly min_bucket_size: PolicyWidenBoundChange<number> | null;
  readonly expires_at: PolicyWidenBoundChange<string> | null;
};

function extras<T extends string>(next: readonly T[], previous: readonly T[]): T[] {
  const allowed = new Set(previous);
  return next.filter((item) => !allowed.has(item));
}

function slidingWeeks(window: SlidingWeeksWindow | undefined): number | null {
  return window === undefined ? null : window.weeks;
}

/**
 * Unique typed comparison used both to refuse `rotate-token` without
 * `--allow-widen` and to print / audit the diff when the flag is set.
 */
export function policyWidenDiff(
  previous: AggregateOnlyPolicy,
  next: AggregateOnlyPolicy,
  now: Date,
  issuedAt: string,
): PolicyWidenDiff {
  const domains = extras(next.domains, previous.domains);
  const kinds = extras(next.kinds, previous.kinds);
  const fields = extras(next.allowed_fields, previous.allowed_fields);
  const metrics = extras(next.allowed_metrics, previous.allowed_metrics);
  const sensitivity =
    SENSITIVITY_RANK[next.max_sensitivity] > SENSITIVITY_RANK[previous.max_sensitivity]
      ? { from: previous.max_sensitivity, to: next.max_sensitivity }
      : null;
  // `week` publishes a per-week series; `all` is the coarser total.
  const granularity =
    previous.granularity === "all" && next.granularity === "week"
      ? { from: previous.granularity, to: next.granularity }
      : null;
  const min_bucket_size =
    next.min_bucket_size < previous.min_bucket_size
      ? { from: previous.min_bucket_size, to: next.min_bucket_size }
      : null;

  const issuedMs = Date.parse(issuedAt);
  const prevExpiresMs = Date.parse(previous.expires_at);
  const nextExpiresMs = Date.parse(next.expires_at);
  const originMs = prevExpiresMs - issuedMs;
  const maxExpiresMs = now.getTime() + Math.max(0, originMs);
  const maxExpiresIso = new Date(maxExpiresMs).toISOString();
  const expires_at =
    !(nextExpiresMs <= maxExpiresMs)
      ? { from: maxExpiresIso, to: next.expires_at }
      : null;

  const prevWeeks = slidingWeeks(previous.window);
  const nextWeeks = slidingWeeks(next.window);
  let sliding: PolicyWidenBoundChange<number | null> | null = null;
  if (prevWeeks !== null && nextWeeks === null) {
    sliding = { from: prevWeeks, to: null };
  } else if (prevWeeks !== null && nextWeeks !== null && nextWeeks > prevWeeks) {
    sliding = { from: prevWeeks, to: nextWeeks };
  }

  let notBefore: PolicyWidenBoundChange<string> | null =
    next.not_before < previous.not_before
      ? { from: previous.not_before, to: next.not_before }
      : null;
  let notAfter: PolicyWidenBoundChange<string | null> | null = null;

  if (previous.window === undefined && next.window === undefined) {
    const prevAfter = previous.not_after ?? null;
    const nextAfter = next.not_after ?? null;
    if (prevAfter !== null && nextAfter === null) {
      notAfter = { from: prevAfter, to: null };
    } else if (prevAfter !== null && nextAfter !== null && nextAfter > prevAfter) {
      notAfter = { from: prevAfter, to: nextAfter };
    }
  } else {
    const prevBounds = policyVisibleBounds(previous, now);
    const nextBounds = policyVisibleBounds(next, now);
    if (notBefore === null && nextBounds.notBefore < prevBounds.notBefore) {
      notBefore = { from: prevBounds.notBefore, to: nextBounds.notBefore };
    }
    const prevAfter = prevBounds.notAfter ?? null;
    const nextAfter = nextBounds.notAfter ?? null;
    if (prevAfter !== null && nextAfter === null) {
      notAfter = { from: prevAfter, to: null };
    } else if (prevAfter !== null && nextAfter !== null && nextAfter > prevAfter) {
      notAfter = { from: prevAfter, to: nextAfter };
    }
  }

  const window =
    sliding === null && notBefore === null && notAfter === null
      ? null
      : { sliding_weeks: sliding, not_before: notBefore, not_after: notAfter };

  return {
    domains,
    kinds,
    fields,
    metrics,
    sensitivity,
    granularity,
    window,
    min_bucket_size,
    expires_at,
  };
}

export function policyWidenDiffIsWidening(diff: PolicyWidenDiff): boolean {
  return (
    diff.domains.length > 0 ||
    diff.kinds.length > 0 ||
    diff.fields.length > 0 ||
    diff.metrics.length > 0 ||
    diff.sensitivity !== null ||
    diff.granularity !== null ||
    diff.window !== null ||
    diff.min_bucket_size !== null ||
    diff.expires_at !== null
  );
}

/** True when `next` grants more than `previous`. Same source as the stderr diff. */
export function policyWidens(
  previous: AggregateOnlyPolicy,
  next: AggregateOnlyPolicy,
  now: Date,
  issuedAt: string,
): boolean {
  return policyWidenDiffIsWidening(policyWidenDiff(previous, next, now, issuedAt));
}

/** Serializable widen payload shared by stderr and the rotate audit row. */
export function policyWidenDiffJson(diff: PolicyWidenDiff): Record<string, unknown> {
  return {
    domains: diff.domains,
    kinds: diff.kinds,
    fields: diff.fields,
    metrics: diff.metrics,
    sensitivity: diff.sensitivity,
    granularity: diff.granularity,
    window: diff.window,
    min_bucket_size: diff.min_bucket_size,
    expires_at: diff.expires_at,
  };
}

/** One stderr line: structured JSON of every widened dimension. */
export function formatPolicyWidenDiff(diff: PolicyWidenDiff): string {
  return `rotate-token widen: ${JSON.stringify(policyWidenDiffJson(diff))}`;
}
