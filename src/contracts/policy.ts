import { z } from "zod";
import {
  AGGREGATE_GRANULARITIES,
  type AggregateGranularity,
  type AggregatePayload,
  DEFAULT_MIN_BUCKET_SIZE,
  MAX_WEEK_BUCKETS,
  type StateCountPayload,
} from "./aggregate.js";
import { CLOSED_DOMAINS, type Domain } from "./domain.js";
import { MAX_ALLOWED_METRICS, METRIC_NAME_RE } from "./metric-name.js";
import {
  isMetricExposableFieldPath,
  METRIC_EXPOSABLE_FIELD_PATHS,
  RECORD_KINDS,
  STATE_EXPOSABLE_FIELD_PATHS,
  type FieldPathOf,
  type MetricExposableFieldPath,
  type RecordKind,
} from "./records.js";
import { SENSITIVITY_LEVELS, type Sensitivity } from "./sensitivity.js";
import {
  iso8601ExpiresAt,
  isUtcMondayMidnight,
  normalizeInstant,
  shiftUtcMondays,
  utcMondayOfIsoWeekContaining,
} from "./time.js";

/**
 * Default absolute lower bound: Monday UTC midnight of the ISO week that
 * contains the Unix epoch (1970-01-01 was a Thursday).
 */
export const NOT_BEFORE_EPOCH_MONDAY = "1969-12-29T00:00:00.000Z";

/**
 * Absolute ceiling on MCP token lifetime at mint and rotate.
 * Renewable with `rotate-token` (each successor gets a fresh server issued_at).
 */
export const MAX_MCP_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** Mint/rotate refusal when `expires_at` is beyond {@link MAX_MCP_TOKEN_TTL_MS}. */
export const MCP_TOKEN_TTL_EXCEEDED =
  "MCP token expires_at exceeds 90 days; renew with rotate-token";

/** Aligned with harness McpTokenPolicy.mode — no `raw`. */
export const POLICY_MODES = ["filtered", "aggregate_only"] as const;
export type PolicyMode = (typeof POLICY_MODES)[number];

/** Non-empty list enforced at the type level. */
export type NonEmpty<T> = readonly [T, ...T[]];

/** Sliding closed-week window — week granularity only (typed + validated). */
export type SlidingWeeksWindow = {
  readonly kind: "sliding_weeks";
  readonly weeks: number;
};

type McpPolicyBase<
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
   * Non-empty allowlist of metric names (strict grammar). Any other metric
   * yields the opaque denial; `tools/list` never enumerates DB metrics.
   */
  readonly allowed_metrics: NonEmpty<string>;
  /**
   * Absolute lower bound on visible points (`ts >= not_before`). Fixed at mint
   * so the window cannot slide and isolate dropped points under `all`.
   * Must be Monday 00:00:00.000 UTC so week-mode tokens cannot peel mid-week.
   */
  readonly not_before: string;
  /**
   * Optional absolute exclusive upper bound (`ts < not_after`). Must be Monday
   * 00:00:00.000 UTC and strictly after `not_before`, so a bound aligns with a
   * closed ISO week end and cannot peel mid-week.
   */
  readonly not_after?: string;
};

/**
 * Absolute (non-sliding) policy. `window` is forbidden so a sliding window
 * cannot be smuggled onto `granularity: "all"`.
 */
export type AbsoluteMcpPolicyGrammar<
  K extends RecordKind = RecordKind,
  Mode extends PolicyMode = PolicyMode,
> = McpPolicyBase<K, Mode> & {
  readonly granularity: AggregateGranularity;
  readonly window?: never;
};

/**
 * Sliding closed-week window. Typed as week-only: `granularity: "all"` is a
 * type error (two `all` reads a week apart would recover each week by difference).
 */
export type SlidingWeekMcpPolicyGrammar<
  K extends RecordKind = RecordKind,
  Mode extends PolicyMode = PolicyMode,
> = McpPolicyBase<K, Mode> & {
  readonly granularity: "week";
  readonly window: SlidingWeeksWindow;
};

export type McpPolicyGrammar<
  K extends RecordKind = RecordKind,
  Mode extends PolicyMode = PolicyMode,
> = AbsoluteMcpPolicyGrammar<K, Mode> | SlidingWeekMcpPolicyGrammar<K, Mode>;

export type AggregateOnlyResult = AggregatePayload;
export type AggregateOnlyPolicy = McpPolicyGrammar<RecordKind, "aggregate_only">;
export type FilteredPolicy = McpPolicyGrammar<RecordKind, "filtered">;

const DomainSchema = z.enum(CLOSED_DOMAINS);
const KindSchema = z.enum(RECORD_KINDS);
const ModeSchema = z.enum(POLICY_MODES);

const MetricNameSchema = z
  .string()
  .regex(METRIC_NAME_RE, { message: "invalid metric name" });

/** Canonical Monday 00:00:00.000 UTC; rejects non-Monday bounds. */
const UtcMondayMidnightSchema = (field: "not_before" | "not_after") =>
  z.string().transform((value, ctx) => {
    const canonical = normalizeInstant(value);
    if (canonical === undefined) {
      ctx.addIssue({
        code: "custom",
        message: `${field} must be ISO-8601 with timezone`,
      });
      return z.NEVER;
    }
    if (!isUtcMondayMidnight(canonical)) {
      ctx.addIssue({
        code: "custom",
        message: `${field} must be Monday 00:00:00.000 UTC`,
      });
      return z.NEVER;
    }
    return canonical;
  });

const NotBeforeSchema = UtcMondayMidnightSchema("not_before");
const NotAfterSchema = UtcMondayMidnightSchema("not_after");

const SlidingWeeksWindowSchema = z
  .object({
    kind: z.literal("sliding_weeks"),
    weeks: z
      .number()
      .int()
      .min(1, { message: "sliding_weeks must be >= 1" })
      .max(MAX_WEEK_BUCKETS, {
        message: `sliding_weeks must be <= ${MAX_WEEK_BUCKETS}`,
      }),
  })
  .strict();

const policyFields = {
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
  allowed_metrics: z
    .array(MetricNameSchema)
    .nonempty()
    .max(MAX_ALLOWED_METRICS, {
      message: `allowed_metrics must have at most ${MAX_ALLOWED_METRICS} entries`,
    }),
  not_before: NotBeforeSchema,
  not_after: NotAfterSchema.optional(),
} as const;

function refineCommon(
  policy: {
    kinds: readonly string[];
    allowed_fields: readonly string[];
    mode: PolicyMode;
    allowed_metrics: readonly string[];
    granularity: string;
    not_before: string;
    not_after?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const kinds = new Set(policy.kinds);
  const metricOnly = kinds.has("metric") && !kinds.has("state");
  const stateOnly = kinds.has("state") && !kinds.has("metric");
  for (const field of policy.allowed_fields) {
    const metricOk = isMetricExposableFieldPath(field);
    const stateOk = (STATE_EXPOSABLE_FIELD_PATHS as readonly string[]).includes(field);
    const allowed = metricOnly ? metricOk : stateOnly ? stateOk : metricOk || stateOk;
    if (!allowed) {
      ctx.addIssue({
        code: "custom",
        message: `unknown or non-exposable allowed_fields path: ${field}`,
        path: ["allowed_fields"],
      });
    }
  }
  if (kinds.has("state") && policy.granularity !== "week") {
    ctx.addIssue({
      code: "custom",
      message: 'state reads require granularity "week"',
      path: ["granularity"],
    });
  }
  if (policy.mode === "aggregate_only" && !policy.allowed_fields.includes("value")) {
    ctx.addIssue({
      code: "custom",
      message: 'aggregate_only requires "value" in allowed_fields',
      path: ["allowed_fields"],
    });
  }
  if (new Set(policy.allowed_metrics).size !== policy.allowed_metrics.length) {
    ctx.addIssue({
      code: "custom",
      message: "allowed_metrics must be unique",
      path: ["allowed_metrics"],
    });
  }
  if (policy.not_after !== undefined && !(policy.not_after > policy.not_before)) {
    ctx.addIssue({
      code: "custom",
      message: "not_after must be strictly after not_before",
      path: ["not_after"],
    });
  }
}

/** Absolute window: no `window` key (`.strict()` rejects sliding on `all`). */
const AbsoluteMcpPolicySchema = z
  .object({
    ...policyFields,
    granularity: z.enum(AGGREGATE_GRANULARITIES),
  })
  .strict()
  .superRefine(refineCommon);

/** Sliding weeks: week granularity only. */
const SlidingWeekMcpPolicySchema = z
  .object({
    ...policyFields,
    granularity: z.literal("week"),
    window: SlidingWeeksWindowSchema,
  })
  .strict()
  .superRefine(refineCommon);

/**
 * Discriminated by presence of `window`. A `window` on `granularity: "all"`
 * matches neither branch (absolute is strict without window; sliding requires week).
 */
export const McpPolicySchema = z.union([
  SlidingWeekMcpPolicySchema,
  AbsoluteMcpPolicySchema,
]);

export type McpPolicyParsed = z.infer<typeof McpPolicySchema>;

/**
 * Visible half-open interval `[notBefore, notAfter)` for aggregate reads.
 * Sliding windows cover closed weeks only, exclusive of `not_after` (or of the
 * current ISO week Monday when `not_after` is omitted). `not_before` stays the
 * absolute floor.
 */
export function policyVisibleBounds(
  policy: {
    readonly not_before: string;
    readonly not_after?: string | undefined;
    readonly window?: SlidingWeeksWindow | undefined;
  },
  now: Date,
): { readonly notBefore: string; readonly notAfter?: string } {
  if (policy.window === undefined) {
    if (policy.not_after === undefined) {
      return { notBefore: policy.not_before };
    }
    return { notBefore: policy.not_before, notAfter: policy.not_after };
  }
  const upper = policy.not_after ?? utcMondayOfIsoWeekContaining(now);
  const slidingLower = shiftUtcMondays(upper, -policy.window.weeks);
  const notBefore =
    slidingLower > policy.not_before ? slidingLower : policy.not_before;
  return { notBefore, notAfter: upper };
}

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

export const StateCountPayloadSchema = z
  .object({
    value: z.string().regex(METRIC_NAME_RE, { message: "invalid state value" }),
    count: z.number().int().positive(),
    bucket: z.string().min(1),
  })
  .strict() satisfies z.ZodType<StateCountPayload>;

export { METRIC_EXPOSABLE_FIELD_PATHS };
