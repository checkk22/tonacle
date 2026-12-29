import { z } from "zod";
import {
  AGGREGATE_GRANULARITIES,
  type AggregateGranularity,
  type AggregatePayload,
  DEFAULT_MIN_BUCKET_SIZE,
} from "./aggregate.js";
import { CLOSED_DOMAINS, type Domain } from "./domain.js";
import {
  isMetricExposableFieldPath,
  METRIC_EXPOSABLE_FIELD_PATHS,
  RECORD_KINDS,
  type FieldPathOf,
  type MetricExposableFieldPath,
  type RecordKind,
} from "./records.js";
import { SENSITIVITY_LEVELS, type Sensitivity } from "./sensitivity.js";
import { iso8601ExpiresAt } from "./time.js";

/** Aligned with harness McpTokenPolicy.mode — no `raw`. */
export const POLICY_MODES = ["filtered", "aggregate_only"] as const;
export type PolicyMode = (typeof POLICY_MODES)[number];

/** Non-empty list enforced at the type level. */
export type NonEmpty<T> = readonly [T, ...T[]];

export type McpPolicyGrammar<
  K extends RecordKind = RecordKind,
  Mode extends PolicyMode = PolicyMode,
> = {
  readonly domains: NonEmpty<Domain>;
  readonly kinds: NonEmpty<K>;
  /**
   * Allowlisted INPUT field paths of the kind schema.
   * In `aggregate_only`: must include `"value"` (the aggregatable source field) —
   * NOT the fixed aggregate OUTPUT keys (`AGGREGATE_FIELDS`: count/avg/bucket).
   * In `filtered`: strict projection onto these fields only. `raw_notes` is
   * ingest-only and is not a `MetricExposableFieldPath`.
   */
  readonly allowed_fields: NonEmpty<FieldPathOf<K>>;
  readonly mode: Mode;
  /** Integer ≥ server floor ({@link DEFAULT_MIN_BUCKET_SIZE}). */
  readonly min_bucket_size: number;
  readonly expires_at: string;
  /** Required observation cap (B6 public-token proofs use `"public"`). */
  readonly max_sensitivity: Sensitivity;
  /**
   * Aggregate time grain fixed at mint. `all` → one global bucket;
   * `week` → closed ISO UTC weeks only. Never both on the same token.
   */
  readonly granularity: AggregateGranularity;
};

export type AggregateOnlyResult = AggregatePayload;
export type AggregateOnlyPolicy = McpPolicyGrammar<RecordKind, "aggregate_only">;
export type FilteredPolicy = McpPolicyGrammar<RecordKind, "filtered">;

const DomainSchema = z.enum(CLOSED_DOMAINS);
const KindSchema = z.enum(RECORD_KINDS);
const ModeSchema = z.enum(POLICY_MODES);

export const McpPolicySchema = z
  .object({
    domains: z.array(DomainSchema).nonempty(),
    kinds: z.array(KindSchema).nonempty(),
    allowed_fields: z.array(z.string()).nonempty(),
    mode: ModeSchema,
    min_bucket_size: z
      .number()
      .int()
      .min(DEFAULT_MIN_BUCKET_SIZE, {
        message: `min_bucket_size must be >= ${DEFAULT_MIN_BUCKET_SIZE}`,
      }),
    expires_at: iso8601ExpiresAt,
    max_sensitivity: z.enum(SENSITIVITY_LEVELS),
    granularity: z.enum(AGGREGATE_GRANULARITIES),
  })
  .strict()
  .superRefine((policy, ctx) => {
    for (const field of policy.allowed_fields) {
      if (!isMetricExposableFieldPath(field)) {
        ctx.addIssue({
          code: "custom",
          message: `unknown or non-exposable allowed_fields path: ${field}`,
          path: ["allowed_fields"],
        });
      }
    }
    if (
      policy.mode === "aggregate_only" &&
      !policy.allowed_fields.includes("value")
    ) {
      ctx.addIssue({
        code: "custom",
        message: 'aggregate_only requires "value" in allowed_fields',
        path: ["allowed_fields"],
      });
    }
  });

export type McpPolicyParsed = z.infer<typeof McpPolicySchema>;

export function metricAllowedFields<
  const P extends readonly MetricExposableFieldPath[],
>(
  paths: P & NonEmpty<MetricExposableFieldPath>,
): NonEmpty<MetricExposableFieldPath> {
  return paths;
}

export const AggregatePayloadSchema = z
  .object({
    count: z.number(),
    avg: z.number(),
    bucket: z.string(),
  })
  .strict() satisfies z.ZodType<AggregateOnlyResult>;

export { METRIC_EXPOSABLE_FIELD_PATHS };
