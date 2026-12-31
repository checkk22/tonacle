import { normalizeInstant, type McpTokenPolicy } from "../../../lib/contract.js";

export type PolicyWidenDiff = {
  domains: string[];
  kinds: string[];
  fields: string[];
  metrics: string[];
  sensitivity: { from: string; to: string } | null;
  granularity: { from: string; to: string } | null;
  window: {
    sliding_weeks: { from: number | null; to: number | null } | null;
    not_before: { from: string; to: string } | null;
    not_after: { from: string | null; to: string | null } | null;
  } | null;
  min_bucket_size: { from: number; to: number } | null;
  expires_at: { from: string; to: string } | null;
};

const SENS_RANK: Record<string, number> = {
  public: 0,
  internal: 1,
  secret: 2,
  top_secret: 3,
};

function extras(next: readonly string[], previous: readonly string[]): string[] {
  const allowed = new Set(previous);
  return next.filter((item) => !allowed.has(item));
}

function utcMondayOfNow(now: Date): string {
  const midnight = new Date(now.getTime());
  midnight.setUTCHours(0, 0, 0, 0);
  const day = midnight.getUTCDay();
  midnight.setUTCDate(midnight.getUTCDate() - (day === 0 ? 6 : day - 1));
  return midnight.toISOString();
}

function shiftMondays(mondayIso: string, weeks: number): string {
  const d = new Date(mondayIso);
  d.setUTCDate(d.getUTCDate() + weeks * 7);
  return d.toISOString();
}

function visibleBounds(
  policy: McpTokenPolicy,
  now: Date,
): { notBefore: string; notAfter?: string } {
  const notBeforeAbs = normalizeInstant(policy.not_before) ?? policy.not_before;
  const notAfterAbs =
    policy.not_after === undefined
      ? undefined
      : (normalizeInstant(policy.not_after) ?? policy.not_after);
  if (policy.window === undefined || policy.granularity !== "week") {
    if (notAfterAbs === undefined) return { notBefore: notBeforeAbs };
    return { notBefore: notBeforeAbs, notAfter: notAfterAbs };
  }
  const upper = notAfterAbs ?? utcMondayOfNow(now);
  const slidingLower = shiftMondays(upper, -policy.window.weeks);
  return {
    notBefore: slidingLower > notBeforeAbs ? slidingLower : notBeforeAbs,
    notAfter: upper,
  };
}

function slidingWeeks(policy: McpTokenPolicy): number | null {
  return policy.window === undefined ? null : policy.window.weeks;
}

export function policyWidenDiff(
  previous: McpTokenPolicy,
  next: McpTokenPolicy,
  now: Date,
  issuedAt: string,
  opts: { ignoreMinBucketWiden?: boolean; ignoreExpiresWiden?: boolean } = {},
): PolicyWidenDiff {
  const domains = extras(next.domains, previous.domains);
  const kinds = extras(next.kinds, previous.kinds);
  const fields = extras(next.allowed_fields, previous.allowed_fields);
  const metrics = extras(next.allowed_metrics, previous.allowed_metrics);
  const sensitivity =
    (SENS_RANK[next.max_sensitivity] ?? 0) > (SENS_RANK[previous.max_sensitivity] ?? 0)
      ? { from: previous.max_sensitivity, to: next.max_sensitivity }
      : null;
  const granularity =
    previous.granularity === "all" && next.granularity === "week"
      ? { from: previous.granularity, to: next.granularity }
      : null;
  const min_bucket_size =
    opts.ignoreMinBucketWiden !== true && next.min_bucket_size < previous.min_bucket_size
      ? { from: previous.min_bucket_size, to: next.min_bucket_size }
      : null;

  let expires_at: { from: string; to: string } | null = null;
  if (opts.ignoreExpiresWiden !== true) {
    const issuedMs = Date.parse(issuedAt);
    const prevExpiresMs = Date.parse(previous.expires_at);
    const nextExpiresMs = Date.parse(next.expires_at);
    const originMs = prevExpiresMs - issuedMs;
    const maxExpiresMs = now.getTime() + Math.max(0, originMs);
    const maxExpiresIso = new Date(maxExpiresMs).toISOString();
    if (!(nextExpiresMs <= maxExpiresMs)) {
      expires_at = { from: maxExpiresIso, to: next.expires_at };
    }
  }

  const prevWeeks = slidingWeeks(previous);
  const nextWeeks = slidingWeeks(next);
  let sliding: { from: number | null; to: number | null } | null = null;
  if (prevWeeks !== null && nextWeeks === null) {
    sliding = { from: prevWeeks, to: null };
  } else if (prevWeeks !== null && nextWeeks !== null && nextWeeks > prevWeeks) {
    sliding = { from: prevWeeks, to: nextWeeks };
  }

  const prevBefore = normalizeInstant(previous.not_before) ?? previous.not_before;
  const nextBefore = normalizeInstant(next.not_before) ?? next.not_before;
  let notBefore: { from: string; to: string } | null =
    nextBefore < prevBefore ? { from: prevBefore, to: nextBefore } : null;
  let notAfter: { from: string | null; to: string | null } | null = null;

  if (previous.window === undefined && next.window === undefined) {
    const prevAfter =
      previous.not_after === undefined
        ? null
        : (normalizeInstant(previous.not_after) ?? previous.not_after);
    const nextAfter =
      next.not_after === undefined
        ? null
        : (normalizeInstant(next.not_after) ?? next.not_after);
    if (prevAfter !== null && nextAfter === null) {
      notAfter = { from: prevAfter, to: null };
    } else if (prevAfter !== null && nextAfter !== null && nextAfter > prevAfter) {
      notAfter = { from: prevAfter, to: nextAfter };
    }
  } else {
    const prevBounds = visibleBounds(previous, now);
    const nextBounds = visibleBounds(next, now);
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

export function formatPolicyWidenDiff(diff: PolicyWidenDiff): string {
  return `rotate-token widen: ${JSON.stringify(policyWidenDiffJson(diff))}`;
}
