import { z } from "zod";
import { CLOSED_DOMAINS } from "./domain.js";
import { METRIC_NAME_RE } from "./metric-name.js";
import { SensitivitySchema, type Sensitivity } from "./sensitivity.js";
import { normalizeInstant } from "./time.js";

/** T0/T1 deliver only `metric`; union is open for future kinds without breaking metric. */
export const RECORD_KINDS = ["metric"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

/**
 * Fields accepted at ingest for kind `metric`.
 * `raw_notes` is optional sensitive free text — never exposable via policy.
 * Metric names share {@link METRIC_NAME_RE} with CSV, MQTT config, and policies.
 */
export const MetricInputFieldsSchema = z
  .object({
    metric: z.string().regex(METRIC_NAME_RE, { message: "invalid metric name" }),
    value: z.number(),
    ts: z.string().min(1),
    tags: z.array(z.string()).optional(),
    raw_notes: z.string().optional(),
  })
  .strict();

export type MetricInputFields = z.infer<typeof MetricInputFieldsSchema>;

/** @deprecated Use MetricInputFieldsSchema — kept as ingest alias. */
export const MetricFieldsSchema = MetricInputFieldsSchema;
export type MetricFields = MetricInputFields;

export type MetricRecord = {
  readonly kind: "metric";
  readonly id: string;
  readonly sensitivity: Sensitivity;
  readonly source: string;
  readonly occurred_at: string;
  readonly fields: MetricInputFields;
};

export type DomainRecord = MetricRecord;

export const MetricRecordSchema = z
  .object({
    kind: z.literal("metric"),
    id: z.string().min(1),
    sensitivity: SensitivitySchema,
    source: z.string().min(1),
    occurred_at: z.string().min(1),
    fields: MetricInputFieldsSchema,
  })
  .strict();

export const DomainRecordSchema = z.discriminatedUnion("kind", [
  MetricRecordSchema,
]);

/** Paths that may be ingested on kind metric. */
export type MetricInputFieldPath =
  | "metric"
  | "value"
  | "ts"
  | "tags"
  | "raw_notes";

/**
 * Paths a policy may allow. `raw_notes` is excluded — ingest-only, never
 * projectable / aggregatable through MCP.
 */
export type MetricExposableFieldPath = "metric" | "value" | "ts" | "tags";

export type FieldPathsForKind = {
  metric: MetricExposableFieldPath;
};

export type FieldPathOf<K extends RecordKind> = FieldPathsForKind[K];

export const METRIC_INPUT_FIELD_PATHS = [
  "metric",
  "value",
  "ts",
  "tags",
  "raw_notes",
] as const satisfies readonly MetricInputFieldPath[];

export const METRIC_EXPOSABLE_FIELD_PATHS = [
  "metric",
  "value",
  "ts",
  "tags",
] as const satisfies readonly MetricExposableFieldPath[];

/** Policy allowlist check — exposable paths only (`raw_notes` rejected). */
export function isMetricExposableFieldPath(
  path: string,
): path is MetricExposableFieldPath {
  return (METRIC_EXPOSABLE_FIELD_PATHS as readonly string[]).includes(path);
}

/** @deprecated Prefer isMetricExposableFieldPath for policies. */
export function isMetricFieldPath(path: string): path is MetricExposableFieldPath {
  return isMetricExposableFieldPath(path);
}

/** @deprecated Prefer METRIC_EXPOSABLE_FIELD_PATHS for policies. */
export const METRIC_FIELD_PATHS = METRIC_EXPOSABLE_FIELD_PATHS;

/** @deprecated Prefer MetricExposableFieldPath for policies. */
export type MetricFieldPath = MetricExposableFieldPath;

/** Same instant rules as CSV import → canonical UTC. */
const IngestOccurredAtSchema = z.string().transform((value, ctx) => {
  const utc = normalizeInstant(value);
  if (utc === undefined) {
    ctx.addIssue({
      code: "custom",
      message: "occurred_at must be ISO-8601 with timezone",
    });
    return z.NEVER;
  }
  return utc;
});

/** HTTP ingest wire schema (harness IngestEvent) — product boundary, .strict(). */
export const IngestEventSchema = z
  .object({
    domain: z.enum(CLOSED_DOMAINS),
    source: z.string().min(1),
    sensitivity: SensitivitySchema,
    occurred_at: IngestOccurredAtSchema,
    metrics: z
      .record(
        z.string().regex(METRIC_NAME_RE, { message: "invalid metric name" }),
        z.number(),
      )
      .optional(),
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
