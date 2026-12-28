import { z } from "zod";
import { CLOSED_DOMAINS } from "./domain.js";
import { SensitivitySchema, type Sensitivity } from "./sensitivity.js";

/** T0/T1 deliver only `metric`; union is open for future kinds without breaking metric. */
export const RECORD_KINDS = ["metric"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

export const MetricFieldsSchema = z
  .object({
    metric: z.string().min(1),
    value: z.number(),
    ts: z.string().min(1),
    tags: z.array(z.string()).optional(),
    /** Sensitive free text — optional; never in default policies; canary-tested. */
    raw_notes: z.string().optional(),
  })
  .strict();

export type MetricFields = z.infer<typeof MetricFieldsSchema>;

export type MetricRecord = {
  readonly kind: "metric";
  readonly id: string;
  readonly sensitivity: Sensitivity;
  readonly source: string;
  readonly occurred_at: string;
  readonly fields: MetricFields;
};

export type DomainRecord = MetricRecord;

export const MetricRecordSchema = z
  .object({
    kind: z.literal("metric"),
    id: z.string().min(1),
    sensitivity: SensitivitySchema,
    source: z.string().min(1),
    occurred_at: z.string().min(1),
    fields: MetricFieldsSchema,
  })
  .strict();

export const DomainRecordSchema = z.discriminatedUnion("kind", [
  MetricRecordSchema,
]);

/**
 * Paths inside the metric kind schema.
 * Policy `allowed_fields` lists INPUT paths (aggregatable / projectable),
 * never the fixed aggregate OUTPUT keys (`AGGREGATE_FIELDS`).
 */
export type MetricFieldPath = "metric" | "value" | "ts" | "tags" | "raw_notes";

export type FieldPathsForKind = {
  metric: MetricFieldPath;
};

export type FieldPathOf<K extends RecordKind> = FieldPathsForKind[K];

export const METRIC_FIELD_PATHS = [
  "metric",
  "value",
  "ts",
  "tags",
  "raw_notes",
] as const satisfies readonly MetricFieldPath[];

export function isMetricFieldPath(path: string): path is MetricFieldPath {
  return (METRIC_FIELD_PATHS as readonly string[]).includes(path);
}

/** HTTP ingest wire schema (harness IngestEvent) — product boundary, .strict(). */
export const IngestEventSchema = z
  .object({
    domain: z.enum(CLOSED_DOMAINS),
    source: z.string().min(1),
    sensitivity: SensitivitySchema,
    occurred_at: z.string().min(1),
    metrics: z.record(z.string(), z.number()).optional(),
    raw_notes: z.string().optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export type IngestEventWire = z.infer<typeof IngestEventSchema>;

export type Tombstone = {
  readonly record_id: string;
  readonly tombstoned_at: string;
  readonly reason?: string;
};
