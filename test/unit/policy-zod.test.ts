import { describe, expect, it } from "vitest";
import { McpPolicySchema } from "../../src/contracts/policy.js";

describe("McpPolicySchema", () => {
  it("rejects empty kinds", () => {
    const parsed = McpPolicySchema.safeParse({
      domains: ["health"],
      kinds: [],
      allowed_fields: ["metric"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      expires_at: "2099-01-01T00:00:00Z",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects unknown allowed_fields", () => {
    const parsed = McpPolicySchema.safeParse({
      domains: ["health"],
      kinds: ["metric"],
      allowed_fields: ["not_a_real_path"],
      mode: "raw",
      min_bucket_size: 5,
      expires_at: "2099-01-01T00:00:00Z",
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts valid aggregate_only policy", () => {
    const parsed = McpPolicySchema.safeParse({
      domains: ["health"],
      kinds: ["metric"],
      allowed_fields: ["metric", "value"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      expires_at: "2099-01-01T00:00:00Z",
    });
    expect(parsed.success).toBe(true);
  });
});
