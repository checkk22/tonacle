import { z } from "zod";
import { SensitivitySchema, type Sensitivity } from "./sensitivity.js";

/** T0/T1 deliver only `metric`; union is open for future kinds without breaking metric. */
export const RECORD_KINDS = ["metric"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

export const MetricFieldsSchema = z.object({
  metric: z.string().min(1),
  value: z.number(),
  ts: z.string().datetime({ offset: true }).or(z.string().min(1)),
  tags: z.array(z.string()).optional(),
});

export type MetricFields = z.infer<typeof MetricFieldsSchema>;

export type MetricRecord = {
  readonly kind: "metric";
  readonly id: string;
  readonly sensitivity: Sensitivity;
  readonly source: string;
  readonly occurred_at: string;
  readonly fields: MetricFields;
};

/**
 * Discriminated union on `kind`. Adding a new kind is a non-breaking extension
 * for existing `metric` consumers.
 */
export type DomainRecord = MetricRecord;

export const MetricRecordSchema = z.object({
  kind: z.literal("metric"),
  id: z.string().min(1),
  sensitivity: SensitivitySchema,
  source: z.string().min(1),
  occurred_at: z.string().min(1),
  fields: MetricFieldsSchema,
});

export const DomainRecordSchema = z.discriminatedUnion("kind", [
  MetricRecordSchema,
]);

/** Allowlisted field paths inside a kind's schema (static + zod). */
export type MetricFieldPath = "metric" | "value" | "ts" | "tags";

export type FieldPathsForKind = {
  metric: MetricFieldPath;
};

export type FieldPathOf<K extends RecordKind> = FieldPathsForKind[K];

export const METRIC_FIELD_PATHS = [
  "metric",
  "value",
  "ts",
  "tags",
] as const satisfies readonly MetricFieldPath[];

export function isMetricFieldPath(path: string): path is MetricFieldPath {
  return (METRIC_FIELD_PATHS as readonly string[]).includes(path);
}

/**
 * Soft-delete marker. Physical DELETE on `records` is forbidden by product rules;
 * tombstones live in the `tombstones` table (see migrations).
 */
export type Tombstone = {
  readonly record_id: string;
  readonly tombstoned_at: string;
  readonly reason?: string;
};
