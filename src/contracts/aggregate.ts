/** Fixed aggregate response schema — must match harness AGGREGATE_FIELDS. */
export const AGGREGATE_FIELDS = ["count", "avg", "min", "max", "bucket"] as const;
export type AggregateField = (typeof AGGREGATE_FIELDS)[number];

export type AggregatePayload = {
  count: number;
  avg: number;
  min: number;
  max: number;
  bucket: string;
};

export const DEFAULT_MIN_BUCKET_SIZE = 5;
