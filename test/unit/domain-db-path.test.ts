import { describe, expect, it } from "vitest";
import { openDomainDb } from "../../src/storage/domain-db.js";

describe("openDomainDb path ↔ domain", () => {
  it("accepts DATA_FILES basename", () => {
    expect(() => openDomainDb("health", "/data/health.db")).not.toThrow();
    expect(() => openDomainDb("finance", "/var/lib/finance.db")).not.toThrow();
  });

  it("rejects mismatched filename", () => {
    expect(() => openDomainDb("health", "/data/finance.db")).toThrow(/health\.db/i);
    expect(() => openDomainDb("docs", "/tmp/audit.db")).toThrow(/docs\.db/i);
  });
});
