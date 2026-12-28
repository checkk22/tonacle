import { describe, expect, it } from "vitest";
import {
  AGGREGATE_FIELDS as ProductAgg,
  CLOSED_DOMAINS as ProductDomains,
  HKDF,
  OPAQUE_PERMISSION_DENIED as ProductDeny,
  SQLCIPHER,
  toWireDenial,
} from "../../src/contracts/index.js";
import {
  AGGREGATE_FIELDS as HarnessAgg,
  CLOSED_DOMAINS as HarnessDomains,
  CRYPTO,
  OPAQUE_PERMISSION_DENIED as HarnessDeny,
} from "../../harness/lib/contract.js";

describe("product contracts ≡ harness frozen contract", () => {
  it("Domain / CLOSED_DOMAINS", () => {
    expect([...ProductDomains]).toEqual([...HarnessDomains]);
  });

  it("AGGREGATE_FIELDS", () => {
    expect([...ProductAgg]).toEqual([...HarnessAgg]);
  });

  it("OPAQUE_PERMISSION_DENIED wire shape", () => {
    expect(toWireDenial(ProductDeny)).toEqual(HarnessDeny);
  });

  it("HKDF / SQLCipher constants", () => {
    expect(SQLCIPHER.cipher).toBe(CRYPTO.cipher);
    expect(HKDF.salt).toBe(CRYPTO.hkdfSalt);
    expect(HKDF.auditInfo).toBe(CRYPTO.auditInfo);
    for (const d of ProductDomains) {
      expect(HKDF.domainInfo(d)).toBe(CRYPTO.domainInfo(d));
    }
  });
});
