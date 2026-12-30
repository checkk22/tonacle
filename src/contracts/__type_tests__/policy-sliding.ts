import type {
  AbsoluteMcpPolicyGrammar,
  McpPolicyGrammar,
  SlidingWeekMcpPolicyGrammar,
} from "../policy.js";
import { metricAllowedFields } from "../policy.js";

const okFields = metricAllowedFields(["metric", "value"]);

const slidingOk: SlidingWeekMcpPolicyGrammar<"metric"> = {
  domains: ["health"],
  kinds: ["metric"],
  allowed_fields: okFields,
  mode: "aggregate_only",
  min_bucket_size: 5,
  max_sensitivity: "secret",
  granularity: "week",
  expires_at: "2099-01-01T00:00:00Z",
  allowed_metrics: ["heart_rate"],
  not_before: "1969-12-29T00:00:00.000Z",
  window: { kind: "sliding_weeks", weeks: 12 },
};
void slidingOk;

const absoluteWithNotAfter: AbsoluteMcpPolicyGrammar<"metric"> = {
  domains: ["health"],
  kinds: ["metric"],
  allowed_fields: okFields,
  mode: "aggregate_only",
  min_bucket_size: 5,
  max_sensitivity: "secret",
  granularity: "all",
  expires_at: "2099-01-01T00:00:00Z",
  allowed_metrics: ["heart_rate"],
  not_before: "2024-11-04T00:00:00.000Z",
  not_after: "2025-01-06T00:00:00.000Z",
};
void absoluteWithNotAfter;

const slidingOnAll: AbsoluteMcpPolicyGrammar<"metric"> = {
  domains: ["health"],
  kinds: ["metric"],
  allowed_fields: okFields,
  mode: "aggregate_only",
  min_bucket_size: 5,
  max_sensitivity: "secret",
  granularity: "all",
  expires_at: "2099-01-01T00:00:00Z",
  allowed_metrics: ["heart_rate"],
  not_before: "1969-12-29T00:00:00.000Z",
  // @ts-expect-error sliding_weeks is forbidden on absolute / all policies
  window: { kind: "sliding_weeks", weeks: 4 },
};
void slidingOnAll;

const asUnion: McpPolicyGrammar<"metric"> = slidingOk;
void asUnion;
