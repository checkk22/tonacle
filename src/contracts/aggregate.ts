/** Fixed aggregate response schema — must match harness AGGREGATE_FIELDS. */
export const AGGREGATE_FIELDS = ["count", "avg", "bucket"] as const;
export type AggregateField = (typeof AGGREGATE_FIELDS)[number];

export type AggregatePayload = {
  count: number;
  avg: number;
  bucket: string;
};

export const DEFAULT_MIN_BUCKET_SIZE = 5;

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
