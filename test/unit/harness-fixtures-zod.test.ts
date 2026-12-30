import { describe, expect, it } from "vitest";
import {
  b4SmallBucketPolicy,
  b6PublicCappedPolicy,
  emptyDomainsPolicy,
  expiredHealthPolicy,
  financeEventWithIban,
  healthAggregatePolicy,
  healthEventsWithCanary,
  namedValidHarnessPolicies,
  sensitivityDowngradeEvents,
  witnessHealthEvents,
} from "../../harness/lib/fixtures.js";
import { DEFAULT_MIN_BUCKET_SIZE } from "../../harness/lib/contract.js";
import { McpPolicySchema } from "../../src/contracts/policy.js";
import {
  IngestEventSchema,
  MetricInputFieldsSchema,
} from "../../src/contracts/records.js";

describe("harness fixtures ≡ product zod schemas", () => {
  it("every named valid harness policy validates", () => {
    for (const { name, policy } of namedValidHarnessPolicies()) {
      const parsed = McpPolicySchema.safeParse(policy);
      expect(parsed.success, `${name}: ${JSON.stringify(policy)}`).toBe(true);
    }
    expect(healthAggregatePolicy().kinds).toEqual(["metric"]);
    expect(healthAggregatePolicy().allowed_fields).toEqual(["value"]);
    expect(b4SmallBucketPolicy().min_bucket_size).toBe(DEFAULT_MIN_BUCKET_SIZE);
    expect(b6PublicCappedPolicy().max_sensitivity).toBe("public");
    expect(b6PublicCappedPolicy().min_bucket_size).toBe(DEFAULT_MIN_BUCKET_SIZE);
    expect(McpPolicySchema.safeParse(expiredHealthPolicy()).success).toBe(true);
  });

  it("empty domains policy is rejected by product zod", () => {
    const parsed = McpPolicySchema.safeParse(emptyDomainsPolicy());
    expect(parsed.success).toBe(false);
  });

  it("allowed_fields raw_notes is rejected in filtered and aggregate_only", () => {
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
        allowed_metrics: ["heart_rate"],
        not_before: "1969-12-29T00:00:00Z",
      });
      expect(parsed.success, mode).toBe(false);
    }
  });

  it("raw_notes remains a valid optional ingest field", () => {
    expect(
      MetricInputFieldsSchema.safeParse({
        metric: "heart_rate",
        value: 70,
        ts: "2099-01-01T00:00:00Z",
        raw_notes: "patient note",
      }).success,
    ).toBe(true);
  });

  it("all witness / canary / finance / downgrade ingest events validate", () => {
    const events = [
      ...witnessHealthEvents(),
      ...healthEventsWithCanary(3),
      financeEventWithIban(),
      ...sensitivityDowngradeEvents(),
    ];
    for (const event of events) {
      const parsed = IngestEventSchema.safeParse(event);
      expect(parsed.success, JSON.stringify(event)).toBe(true);
    }
    expect(sensitivityDowngradeEvents()).toHaveLength(DEFAULT_MIN_BUCKET_SIZE);
  });

  it("unknown ingest fields are still rejected", () => {
    const parsed = IngestEventSchema.safeParse({
      domain: "health",
      source: "source-x",
      sensitivity: "secret",
      occurred_at: new Date().toISOString(),
      metrics: { heart_rate: 1 },
      iban: "FR76",
    });
    expect(parsed.success).toBe(false);
  });
});
