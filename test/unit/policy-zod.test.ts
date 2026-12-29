import { describe, expect, it } from "vitest";
import { McpPolicySchema } from "../../src/contracts/policy.js";
import { DomainRecordSchema, MetricFieldsSchema } from "../../src/contracts/records.js";
import { IngestCapabilityTokenSchema } from "../../src/contracts/tokens.js";
import { POLICY_MODES } from "../../src/contracts/policy.js";
import type { McpTokenPolicy } from "../../harness/lib/contract.js";

describe("McpPolicySchema strict + harness alignment", () => {
  it("rejects empty kinds", () => {
    const parsed = McpPolicySchema.safeParse({
      domains: ["health"],
      kinds: [],
      allowed_fields: ["metric"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      max_sensitivity: "top_secret",
      granularity: "all",
      expires_at: "2099-01-01T00:00:00Z",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects unknown allowed_fields", () => {
    const parsed = McpPolicySchema.safeParse({
      domains: ["health"],
      kinds: ["metric"],
      allowed_fields: ["not_a_real_path"],
      mode: "filtered",
      min_bucket_size: 5,
      max_sensitivity: "top_secret",
      granularity: "all",
      expires_at: "2099-01-01T00:00:00Z",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects allowed_fields raw_notes in filtered and aggregate_only", () => {
    for (const mode of ["filtered", "aggregate_only"] as const) {
      const parsed = McpPolicySchema.safeParse({
        domains: ["health"],
        kinds: ["metric"],
        allowed_fields: ["raw_notes"],
        mode,
        min_bucket_size: 5,
        max_sensitivity: "top_secret",
        granularity: "all",
        expires_at: "2099-01-01T00:00:00Z",
      });
      expect(parsed.success, mode).toBe(false);
    }
  });

  it('rejects aggregate_only without "value" in allowed_fields', () => {
    for (const allowed_fields of [["tags"], ["metric"], ["ts", "tags"]] as const) {
      const parsed = McpPolicySchema.safeParse({
        domains: ["health"],
        kinds: ["metric"],
        allowed_fields,
        mode: "aggregate_only",
        min_bucket_size: 5,
        max_sensitivity: "top_secret",
        granularity: "all",
        expires_at: "2099-01-01T00:00:00Z",
      });
      expect(parsed.success, JSON.stringify(allowed_fields)).toBe(false);
    }
    expect(
      McpPolicySchema.safeParse({
        domains: ["health"],
        kinds: ["metric"],
        allowed_fields: ["tags"],
        mode: "filtered",
        min_bucket_size: 5,
        max_sensitivity: "top_secret",
        granularity: "all",
        expires_at: "2099-01-01T00:00:00Z",
      }).success,
    ).toBe(true);
  });

  it("rejects empty domains", () => {
    const parsed = McpPolicySchema.safeParse({
      domains: [],
      kinds: ["metric"],
      allowed_fields: ["value"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      max_sensitivity: "top_secret",
      granularity: "all",
      expires_at: "2099-01-01T00:00:00Z",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects unknown keys (strict) including writes/raw_notes/iban", () => {
    for (const extra of [{ writes: true }, { raw_notes: "x" }, { iban: "FR76" }]) {
      const parsed = McpPolicySchema.safeParse({
        domains: ["health"],
        kinds: ["metric"],
        allowed_fields: ["metric", "value"],
        mode: "aggregate_only",
        min_bucket_size: 5,
        max_sensitivity: "top_secret",
        granularity: "all",
        expires_at: "2099-01-01T00:00:00Z",
        ...extra,
      });
      expect(parsed.success, JSON.stringify(extra)).toBe(false);
    }
  });

  it("rejects unknown keys inside metric fields (raw_notes is allowed optional ingest)", () => {
    expect(
      MetricFieldsSchema.safeParse({
        metric: "heart_rate",
        value: 70,
        ts: "2099-01-01T00:00:00Z",
        raw_notes: "patient note",
      }).success,
    ).toBe(true);
    for (const extra of [{ writes: 1 }, { iban: "FR76" }]) {
      const parsed = MetricFieldsSchema.safeParse({
        metric: "heart_rate",
        value: 70,
        ts: "2099-01-01T00:00:00Z",
        ...extra,
      });
      expect(parsed.success, JSON.stringify(extra)).toBe(false);
    }
  });

  it("rejects unknown keys on DomainRecord", () => {
    const parsed = DomainRecordSchema.safeParse({
      kind: "metric",
      id: "r1",
      sensitivity: "secret",
      source: "s",
      occurred_at: "2099-01-01T00:00:00Z",
      fields: { metric: "heart_rate", value: 1, ts: "2099-01-01T00:00:00Z" },
      raw_notes: "nope",
    });
    expect(parsed.success).toBe(false);
  });

  it("requires max_sensitivity", () => {
    const base = {
      domains: ["health"],
      kinds: ["metric"],
      allowed_fields: ["metric", "value"],
      mode: "aggregate_only" as const,
      min_bucket_size: 5,
      granularity: "all" as const,
      expires_at: "2099-01-01T00:00:00Z",
    };
    expect(McpPolicySchema.safeParse(base).success).toBe(false);
    expect(McpPolicySchema.safeParse({ ...base, max_sensitivity: "public" }).success).toBe(true);
  });

  it("requires granularity", () => {
    const base = {
      domains: ["health"],
      kinds: ["metric"],
      allowed_fields: ["metric", "value"],
      mode: "aggregate_only" as const,
      min_bucket_size: 5,
      max_sensitivity: "public" as const,
      expires_at: "2099-01-01T00:00:00Z",
    };
    expect(McpPolicySchema.safeParse(base).success).toBe(false);
    expect(McpPolicySchema.safeParse({ ...base, granularity: "week" }).success).toBe(true);
  });

  it("rejects min_bucket_size below server floor", () => {
    const parsed = McpPolicySchema.safeParse({
      domains: ["health"],
      kinds: ["metric"],
      allowed_fields: ["metric"],
      mode: "filtered",
      min_bucket_size: 1,
      max_sensitivity: "top_secret",
      granularity: "all",
      expires_at: "2099-01-01T00:00:00Z",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects expires_at never and non-ISO", () => {
    for (const expires_at of ["never", "tomorrow", "2099-01-01"]) {
      const parsed = McpPolicySchema.safeParse({
        domains: ["health"],
        kinds: ["metric"],
        allowed_fields: ["metric"],
        mode: "filtered",
        min_bucket_size: 5,
        max_sensitivity: "top_secret",
        granularity: "all",
        expires_at,
      });
      expect(parsed.success, expires_at).toBe(false);
    }
  });

  it("mode union equals harness filtered|aggregate_only", () => {
    const harnessModes: McpTokenPolicy["mode"][] = [
      "aggregate_only",
      "filtered",
    ];
    expect([...POLICY_MODES].sort()).toEqual([...harnessModes].sort());
  });

  it("ingest token schema is strict", () => {
    const parsed = IngestCapabilityTokenSchema.safeParse({
      kind: "ingest",
      token_id: "t",
      token_hash: "h",
      domain: "health",
      source: "source-x",
      allowed_kinds: ["metric"],
      allowed_tags: [],
      expires_at: "2099-01-01T00:00:00Z",
      revoked: false,
      extra: true,
    });
    expect(parsed.success).toBe(false);
  });
});
