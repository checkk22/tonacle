import type { McpPolicyGrammar } from "../policy.js";
import { metricAllowedFields } from "../policy.js";

const okFields = metricAllowedFields(["metric", "value"]);

const ok: McpPolicyGrammar<"metric"> = {
  domains: ["health"],
  kinds: ["metric"],
  allowed_fields: okFields,
  mode: "aggregate_only",
  min_bucket_size: 5,
  max_sensitivity: "secret",
  granularity: "all",
  expires_at: "2099-01-01T00:00:00Z",
  allowed_metrics: ["heart_rate"],
  not_before: "1970-01-01T00:00:00.000Z",
};
void ok;

const filtered: McpPolicyGrammar<"metric", "filtered"> = {
  domains: ["health"],
  kinds: ["metric"],
  allowed_fields: okFields,
  mode: "filtered",
  min_bucket_size: 5,
  max_sensitivity: "secret",
  granularity: "all",
  expires_at: "2099-01-01T00:00:00Z",
  allowed_metrics: ["heart_rate"],
  not_before: "1970-01-01T00:00:00.000Z",
};
void filtered;

const badKinds: McpPolicyGrammar = {
  domains: ["health"],
  // @ts-expect-error kinds must be a non-empty tuple
  kinds: [],
  allowed_fields: ["metric"],
  mode: "filtered",
  min_bucket_size: 5,
  max_sensitivity: "secret",
  granularity: "all",
  expires_at: "2099-01-01T00:00:00Z",
  allowed_metrics: ["heart_rate"],
  not_before: "1970-01-01T00:00:00.000Z",
};
void badKinds;

const badMode: McpPolicyGrammar = {
  domains: ["health"],
  kinds: ["metric"],
  allowed_fields: ["metric"],
  // @ts-expect-error mode raw is not part of the harness-aligned union
  mode: "raw",
  min_bucket_size: 5,
  max_sensitivity: "secret",
  granularity: "all",
  expires_at: "2099-01-01T00:00:00Z",
  allowed_metrics: ["heart_rate"],
  not_before: "1970-01-01T00:00:00.000Z",
};
void badMode;
