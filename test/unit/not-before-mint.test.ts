import { describe, expect, it } from "vitest";
import { nextUtcMondayMidnight } from "../../src/contracts/time.js";
import { parseAggregatePolicy } from "../../src/vault/tokens.js";

const base = {
  domains: ["health"],
  kinds: ["metric"],
  allowed_fields: ["value"],
  mode: "aggregate_only" as const,
  min_bucket_size: 5,
  max_sensitivity: "secret" as const,
  granularity: "week" as const,
  expires_at: "2099-01-01T00:00:00Z",
  allowed_metrics: ["heart_rate"],
};

describe("mint not_before error proposes the next Monday", () => {
  it("maps mid-week, late Monday, and Sunday to the following Monday ISO", () => {
    expect(nextUtcMondayMidnight("2024-11-06T00:00:00.000Z")).toBe("2024-11-11T00:00:00.000Z");
    expect(nextUtcMondayMidnight("2024-11-04T00:00:00.001Z")).toBe("2024-11-11T00:00:00.000Z");
    expect(nextUtcMondayMidnight("2024-11-10T23:59:59.999Z")).toBe("2024-11-11T00:00:00.000Z");
    expect(nextUtcMondayMidnight("2024-11-04T12:00:00.000Z")).toBe("2024-11-11T00:00:00.000Z");
  });

  it("rejects Wednesday not_before and names the next Monday, never the previous", () => {
    expect(() => parseAggregatePolicy({ ...base, not_before: "2024-11-06T00:00:00Z" })).toThrow(
      "invalid MCP policy: not_before must be Monday 00:00:00.000 UTC; use 2024-11-11T00:00:00.000Z",
    );
    try {
      parseAggregatePolicy({ ...base, not_before: "2024-11-06T00:00:00Z" });
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      expect(message).toContain("2024-11-11T00:00:00.000Z");
      expect(message).not.toContain("2024-11-04");
    }
  });

  it("rejects Monday 00:00:00.001 and proposes the following week Monday", () => {
    expect(() =>
      parseAggregatePolicy({ ...base, not_before: "2024-11-04T00:00:00.001Z" }),
    ).toThrow(
      "invalid MCP policy: not_before must be Monday 00:00:00.000 UTC; use 2024-11-11T00:00:00.000Z",
    );
    try {
      parseAggregatePolicy({ ...base, not_before: "2024-11-04T00:00:00.001Z" });
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      expect(message).not.toContain("use 2024-11-04T00:00:00.000Z");
    }
  });

  it("accepts Monday midnight", () => {
    expect(
      parseAggregatePolicy({ ...base, not_before: "2024-11-04T00:00:00Z" }).not_before,
    ).toBe("2024-11-04T00:00:00.000Z");
  });
});
