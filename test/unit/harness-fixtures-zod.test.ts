import { describe, expect, it } from "vitest";
import {
  financeEventWithIban,
  healthAggregatePolicy,
  healthEventsWithCanary,
  witnessHealthEvents,
} from "../../harness/lib/fixtures.js";
import { DEFAULT_MIN_BUCKET_SIZE } from "../../harness/lib/contract.js";
import { McpPolicySchema } from "../../src/contracts/policy.js";
import { IngestEventSchema } from "../../src/contracts/records.js";

describe("harness fixtures ≡ product zod schemas", () => {
  it("healthAggregatePolicy (default + B6 public) validates", () => {
    const base = healthAggregatePolicy();
    expect(McpPolicySchema.safeParse(base).success).toBe(true);
    expect(base.kinds).toEqual(["metric"]);
    expect(base.allowed_fields).toEqual(["value"]);
    expect(base.min_bucket_size).toBeGreaterThanOrEqual(DEFAULT_MIN_BUCKET_SIZE);

    const b6 = healthAggregatePolicy({
      max_sensitivity: "public",
      min_bucket_size: DEFAULT_MIN_BUCKET_SIZE,
    });
    expect(McpPolicySchema.safeParse(b6).success).toBe(true);
  });

  it("B3 finance-only denial policy validates", () => {
    const policy = healthAggregatePolicy({ domains: ["finance"] });
    expect(McpPolicySchema.safeParse(policy).success).toBe(true);
  });

  it("expired policy validates", () => {
    const policy = healthAggregatePolicy({
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(McpPolicySchema.safeParse(policy).success).toBe(true);
  });

  it("all witness / canary / finance ingest events validate", () => {
    const events = [
      ...witnessHealthEvents(),
      ...healthEventsWithCanary(3),
      financeEventWithIban(),
      {
        domain: "health" as const,
        source: "source-x",
        sensitivity: "public" as const,
        occurred_at: new Date().toISOString(),
        metrics: { heart_rate: 70 },
        raw_notes: "should stay secret-classified",
      },
    ];
    for (const event of events) {
      const parsed = IngestEventSchema.safeParse(event);
      expect(parsed.success, JSON.stringify(event)).toBe(true);
    }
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
