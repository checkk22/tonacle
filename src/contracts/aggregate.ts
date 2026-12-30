/** Fixed aggregate response schema — must match harness AGGREGATE_FIELDS. */
export const AGGREGATE_FIELDS = ["count", "avg", "bucket"] as const;
export type AggregateField = (typeof AGGREGATE_FIELDS)[number];

export type AggregatePayload = {
  count: number;
  avg: number;
  bucket: string;
};

/** Fixed state-count response schema — never timestamps or raw sequence. */
export const STATE_COUNT_FIELDS = ["value", "count", "bucket"] as const;
export type StateCountField = (typeof STATE_COUNT_FIELDS)[number];

export type StateCountPayload = {
  value: string;
  count: number;
  bucket: string;
};

/** Granularity fixed at mint — tool args stay `{ metric }` only. */
export const AGGREGATE_GRANULARITIES = ["all", "week"] as const;
export type AggregateGranularity = (typeof AGGREGATE_GRANULARITIES)[number];

export const DEFAULT_MIN_BUCKET_SIZE = 5;

/** Week mode publishes at most this many of the most recent publishable weeks. */
export const MAX_WEEK_BUCKETS = 52;

/**
 * Stride for published aggregates: round the policy floor up to a multiple of
 * the server grid so two policies cannot isolate fewer than DEFAULT_MIN_BUCKET_SIZE points.
 */
export function aggregateStride(policyMinBucket: number): number {
  const grid = DEFAULT_MIN_BUCKET_SIZE;
  return Math.ceil(Math.max(policyMinBucket, grid) / grid) * grid;
}

/** Largest multiple of the stride that does not exceed the visible count (0 = deny). */
export function publishedPointCount(visible: number, policyMinBucket: number): number {
  const stride = aggregateStride(policyMinBucket);
  return Math.floor(visible / stride) * stride;
}

/**
 * ISO-8601 week label in UTC (`YYYY-Www`). Used as the `bucket` value in week mode.
 */
export function isoWeekUtc(date: Date): string {
  const day = new Date(date.getTime());
  day.setUTCHours(0, 0, 0, 0);
  const dow = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - dow);
  const isoYear = day.getUTCFullYear();
  const yearStart = new Date(day.getTime());
  yearStart.setUTCMonth(0, 1);
  const week = Math.ceil(((day.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${String(isoYear).padStart(4, "0")}-W${String(week).padStart(2, "0")}`;
}
