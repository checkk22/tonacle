import { describe, expect, it } from "vitest";
import { McpPolicySchema } from "../../src/contracts/policy.js";
import { DomainRecordSchema, MetricFieldsSchema } from "../../src/contracts/records.js";
import { IngestCapabilityTokenSchema } from "../../src/contracts/tokens.js";
import { POLICY_MODES } from "../../src/contracts/policy.js";
import type { McpTokenPolicy } from "../../harness/lib/contract.js";

const base = {
  domains: ["health"],
  kinds: ["metric"],
  allowed_fields: ["metric", "value"],
  mode: "aggregate_only" as const,
  min_bucket_size: 5,
  max_sensitivity: "top_secret" as const,
  granularity: "all" as const,
  expires_at: "2099-01-01T00:00:00Z",
  allowed_metrics: ["heart_rate"],
  not_before: "1969-12-29T00:00:00Z",
};

describe("McpPolicySchema strict + harness alignment", () => {
  it("rejects state reads unless granularity is week", () => {
    const parsed = McpPolicySchema.safeParse({
      ...base,
      kinds: ["state"],
      allowed_fields: ["value"],
      allowed_metrics: ["front_door"],
    });
    expect(parsed.success).toBe(false);
    const week = McpPolicySchema.safeParse({
      ...base,
      kinds: ["state"],
      allowed_fields: ["value"],
      allowed_metrics: ["front_door"],
      granularity: "week",
    });
    expect(week.success).toBe(true);
  });

  it("rejects empty kinds", () => {
    const parsed = McpPolicySchema.safeParse({ ...base, kinds: [] });
    expect(parsed.success).toBe(false);
  });

  it("rejects unknown allowed_fields", () => {
    const parsed = McpPolicySchema.safeParse({
      ...base,
      allowed_fields: ["not_a_real_path"],
      mode: "filtered",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects allowed_fields raw_notes in filtered and aggregate_only", () => {
    for (const mode of ["filtered", "aggregate_only"] as const) {
      const parsed = McpPolicySchema.safeParse({
        ...base,
        allowed_fields: ["raw_notes"],
        mode,
      });
      expect(parsed.success, mode).toBe(false);
    }
  });

  it('rejects aggregate_only without "value" in allowed_fields', () => {
    for (const allowed_fields of [["tags"], ["metric"], ["ts", "tags"]] as const) {
      const parsed = McpPolicySchema.safeParse({ ...base, allowed_fields });
      expect(parsed.success, JSON.stringify(allowed_fields)).toBe(false);
    }
    expect(
      McpPolicySchema.safeParse({
        ...base,
        allowed_fields: ["tags"],
        mode: "filtered",
      }).success,
    ).toBe(true);
  });

  it("rejects empty domains", () => {
    const parsed = McpPolicySchema.safeParse({ ...base, domains: [] });
    expect(parsed.success).toBe(false);
  });

  it("rejects unknown keys (strict) including writes/raw_notes/iban/window_weeks", () => {
    for (const extra of [
      { writes: true },
      { raw_notes: "x" },
      { iban: "FR76" },
      { window_weeks: 4 },
      { closed_weeks: 8 },
    ]) {
      const parsed = McpPolicySchema.safeParse({ ...base, ...extra });
      expect(parsed.success, JSON.stringify(extra)).toBe(false);
    }
  });

  it("accepts optional Monday not_after strictly after not_before", () => {
    expect(
      McpPolicySchema.safeParse({
        ...base,
        not_before: "2024-11-04T00:00:00Z",
        not_after: "2024-11-11T00:00:00Z",
      }).success,
    ).toBe(true);
    expect(
      McpPolicySchema.safeParse({
        ...base,
        not_before: "2024-11-04T00:00:00Z",
        not_after: "2024-11-04T00:00:00Z",
      }).success,
    ).toBe(false);
    expect(
      McpPolicySchema.safeParse({
        ...base,
        not_before: "2024-11-04T00:00:00Z",
        not_after: "2024-11-06T00:00:00Z",
      }).success,
    ).toBe(false);
  });

  it("accepts sliding_weeks only with week granularity", () => {
    expect(
      McpPolicySchema.safeParse({
        ...base,
        granularity: "week",
        window: { kind: "sliding_weeks", weeks: 12 },
      }).success,
    ).toBe(true);
    expect(
      McpPolicySchema.safeParse({
        ...base,
        granularity: "all",
        window: { kind: "sliding_weeks", weeks: 12 },
      }).success,
    ).toBe(false);
    expect(
      McpPolicySchema.safeParse({
        ...base,
        granularity: "week",
        window: { kind: "sliding_weeks", weeks: 0 },
      }).success,
    ).toBe(false);
    expect(
      McpPolicySchema.safeParse({
        ...base,
        granularity: "week",
        window: { kind: "sliding_weeks", weeks: 53 },
      }).success,
    ).toBe(false);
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
    const rest = { ...base, max_sensitivity: undefined };
    expect(McpPolicySchema.safeParse(rest).success).toBe(false);
    expect(McpPolicySchema.safeParse({ ...base, max_sensitivity: "public" }).success).toBe(true);
  });

  it("requires granularity", () => {
    const rest = { ...base, granularity: undefined };
    expect(McpPolicySchema.safeParse(rest).success).toBe(false);
    expect(McpPolicySchema.safeParse({ ...base, granularity: "week" }).success).toBe(true);
  });

  it("requires allowed_metrics (non-empty, unique, strict names, bounded)", () => {
    const rest = { ...base, allowed_metrics: undefined };
    expect(McpPolicySchema.safeParse(rest).success).toBe(false);
    expect(McpPolicySchema.safeParse({ ...base, allowed_metrics: [] }).success).toBe(false);
    expect(
      McpPolicySchema.safeParse({ ...base, allowed_metrics: ["bad name"] }).success,
    ).toBe(false);
    expect(
      McpPolicySchema.safeParse({
        ...base,
        allowed_metrics: ["heart_rate", "heart_rate"],
      }).success,
    ).toBe(false);
    expect(
      McpPolicySchema.safeParse({
        ...base,
        allowed_metrics: Array.from({ length: 33 }, (_, i) => `m${i}`),
      }).success,
    ).toBe(false);
    const ok = McpPolicySchema.safeParse(base);
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.not_before).toBe("1969-12-29T00:00:00.000Z");
  });

  it("requires not_before as a real ISO instant", () => {
    const rest = { ...base, not_before: undefined };
    expect(McpPolicySchema.safeParse(rest).success).toBe(false);
    expect(McpPolicySchema.safeParse({ ...base, not_before: "yesterday" }).success).toBe(false);
    expect(McpPolicySchema.safeParse({ ...base, not_before: "2099-01-01" }).success).toBe(false);
  });

  it("requires not_before to be Monday 00:00:00.000 UTC", () => {
    // 2024-11-06 is Wednesday — mid-week bound would peel days under week mode.
    expect(
      McpPolicySchema.safeParse({ ...base, not_before: "2024-11-06T00:00:00Z" }).success,
    ).toBe(false);
    expect(
      McpPolicySchema.safeParse({ ...base, not_before: "2024-11-04T12:00:00Z" }).success,
    ).toBe(false);
    expect(
      McpPolicySchema.safeParse({ ...base, not_before: "1970-01-01T00:00:00Z" }).success,
    ).toBe(false);
    const monday = McpPolicySchema.safeParse({
      ...base,
      not_before: "2024-11-04T00:00:00Z",
    });
    expect(monday.success).toBe(true);
    if (monday.success) expect(monday.data.not_before).toBe("2024-11-04T00:00:00.000Z");
    // Offset that canonicalizes to Monday midnight is accepted.
    const offset = McpPolicySchema.safeParse({
      ...base,
      not_before: "2024-11-04T01:00:00+01:00",
    });
    expect(offset.success).toBe(true);
    if (offset.success) expect(offset.data.not_before).toBe("2024-11-04T00:00:00.000Z");
  });

  it("rejects min_bucket_size below server floor", () => {
    const parsed = McpPolicySchema.safeParse({
      ...base,
      allowed_fields: ["metric"],
      mode: "filtered",
      min_bucket_size: 1,
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects expires_at never and non-ISO", () => {
    for (const expires_at of ["never", "tomorrow", "2099-01-01"]) {
      const parsed = McpPolicySchema.safeParse({ ...base, expires_at });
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
