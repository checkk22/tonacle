import { z } from "zod";
import {
  AGGREGATE_FIELDS,
  type AggregatePayload,
  DEFAULT_MIN_BUCKET_SIZE,
} from "./aggregate.js";
import { CLOSED_DOMAINS, type Domain } from "./domain.js";
import {
  isMetricFieldPath,
  METRIC_FIELD_PATHS,
  RECORD_KINDS,
  type FieldPathOf,
  type MetricFieldPath,
  type RecordKind,
} from "./records.js";

export const POLICY_MODES = ["raw", "aggregate_only"] as const;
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
   * Allowlist of paths inside the kind schema.
   * Unknown paths are a compile-time error when typed; zod rejects at runtime.
   */
  readonly allowed_fields: NonEmpty<FieldPathOf<K>>;
  readonly mode: Mode;
  readonly min_bucket_size: number;
  readonly expires_at: string;
};

/** Aggregate-only output is exactly AGGREGATE_FIELDS. */
export type AggregateOnlyResult = AggregatePayload;

export type AggregateOnlyPolicy = McpPolicyGrammar<RecordKind, "aggregate_only">;

const DomainSchema = z.enum(CLOSED_DOMAINS);
const KindSchema = z.enum(RECORD_KINDS);
const ModeSchema = z.enum(POLICY_MODES);

export const McpPolicySchema = z
  .object({
    domains: z.array(DomainSchema).nonempty(),
    kinds: z.array(KindSchema).nonempty(),
    allowed_fields: z.array(z.string()).nonempty(),
    mode: ModeSchema,
    min_bucket_size: z.number().int().positive().default(DEFAULT_MIN_BUCKET_SIZE),
    expires_at: z.string().min(1),
  })
  .superRefine((policy, ctx) => {
    for (const field of policy.allowed_fields) {
      if (!isMetricFieldPath(field)) {
        ctx.addIssue({
          code: "custom",
          message: `unknown allowed_fields path: ${field}`,
          path: ["allowed_fields"],
        });
      }
    }
    if (policy.mode === "aggregate_only") {
      for (const field of policy.allowed_fields) {
        if (!(AGGREGATE_FIELDS as readonly string[]).includes(field) &&
            !(METRIC_FIELD_PATHS as readonly string[]).includes(field)) {
          // aggregate_only still allowlists source metric paths; output is fixed
        }
      }
    }
  });

export type McpPolicyParsed = z.infer<typeof McpPolicySchema>;

/** Compile-time helper: only known metric paths are accepted. */
export function metricAllowedFields<const P extends readonly MetricFieldPath[]>(
  paths: P & NonEmpty<MetricFieldPath>,
): NonEmpty<MetricFieldPath> {
  return paths;
}

export const AggregatePayloadSchema = z.object({
  count: z.number(),
  avg: z.number(),
  min: z.number(),
  max: z.number(),
  bucket: z.string(),
}) satisfies z.ZodType<AggregateOnlyResult>;
