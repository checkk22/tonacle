import { describe, expect, it } from "vitest";
import {
  AGGREGATE_FIELDS as ProductAgg,
  AGGREGATE_GRANULARITIES as ProductGran,
  CLOSED_DOMAINS as ProductDomains,
  HKDF,
  isoWeekUtc as productIsoWeek,
  MAX_WEEK_BUCKETS as ProductMaxWeeks,
  OPAQUE_PERMISSION_DENIED as ProductDeny,
  POLICY_MODES,
  SQLCIPHER,
  toWireDenial,
} from "../../src/contracts/index.js";
import {
  AGGREGATE_FIELDS as HarnessAgg,
  AGGREGATE_GRANULARITIES as HarnessGran,
  CLOSED_DOMAINS as HarnessDomains,
  CRYPTO,
  isoWeekUtc as harnessIsoWeek,
  MAX_WEEK_BUCKETS as HarnessMaxWeeks,
  OPAQUE_PERMISSION_DENIED as HarnessDeny,
  type McpTokenPolicy,
} from "../../harness/lib/contract.js";

describe("product contracts ≡ harness frozen contract", () => {
  it("Domain / CLOSED_DOMAINS", () => {
    expect([...ProductDomains]).toEqual([...HarnessDomains]);
  });

  it("AGGREGATE_FIELDS", () => {
    expect([...ProductAgg]).toEqual([...HarnessAgg]);
  });

  it("AGGREGATE_GRANULARITIES and MAX_WEEK_BUCKETS", () => {
    expect([...ProductGran]).toEqual([...HarnessGran]);
    expect(ProductMaxWeeks).toBe(HarnessMaxWeeks);
  });

  it("isoWeekUtc", () => {
    const sample = new Date("2024-11-04T08:00:00Z");
    expect(productIsoWeek(sample)).toBe(harnessIsoWeek(sample));
    expect(productIsoWeek(sample)).toBe("2024-W45");
  });

  it("OPAQUE_PERMISSION_DENIED wire shape", () => {
    expect(toWireDenial(ProductDeny)).toEqual(HarnessDeny);
  });

  it("HKDF / SQLCipher constants (audit SQLCipher info)", () => {
    expect(SQLCIPHER.cipher).toBe(CRYPTO.cipher);
    expect(HKDF.salt).toBe(CRYPTO.hkdfSalt);
    expect(HKDF.auditInfo).toBe(CRYPTO.auditInfo);
    for (const d of ProductDomains) {
      expect(HKDF.domainInfo(d)).toBe(CRYPTO.domainInfo(d));
    }
  });

  it("policy modes match harness", () => {
    const harness: McpTokenPolicy["mode"][] = ["filtered", "aggregate_only"];
    expect([...POLICY_MODES].sort()).toEqual([...harness].sort());
  });
});
