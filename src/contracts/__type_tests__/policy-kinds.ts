import type { McpPolicyGrammar } from "../policy.js";
import { metricAllowedFields } from "../policy.js";

const okFields = metricAllowedFields(["metric", "value"]);

const ok: McpPolicyGrammar<"metric"> = {
  domains: ["health"],
  kinds: ["metric"],
  allowed_fields: okFields,
  mode: "aggregate_only",
  min_bucket_size: 5,
  expires_at: "2099-01-01T00:00:00Z",
};
void ok;

const badKinds: McpPolicyGrammar = {
  domains: ["health"],
  // @ts-expect-error kinds must be a non-empty tuple
  kinds: [],
  allowed_fields: ["metric"],
  mode: "raw",
  min_bucket_size: 5,
  expires_at: "2099-01-01T00:00:00Z",
};
void badKinds;
