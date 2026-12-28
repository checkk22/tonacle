import { describe, expect, it } from "vitest";
import { CLOSED_DOMAINS, HKDF } from "../../src/contracts/index.js";
import { CRYPTO } from "../../harness/lib/contract.js";
import {
  deriveAuditChainHmacKey,
  deriveAuditKey,
  deriveDomainKey,
} from "../../src/storage/sqlcipher.js";

const MASTER = "test-master-passphrase-NOT-FOR-PRODUCTION";

describe("HKDF key separation", () => {
  it("produces 6 distinct keys (4 domains + audit db + audit chain)", () => {
    const keys = [
      ...CLOSED_DOMAINS.map((d) => deriveDomainKey(MASTER, d).toString("hex")),
      deriveAuditKey(MASTER).toString("hex"),
      deriveAuditChainHmacKey(MASTER).toString("hex"),
    ];
    expect(new Set(keys).size).toBe(6);
  });

  it("audit SQLCipher info stays aligned with harness; chain info is distinct", () => {
    expect(HKDF.auditInfo).toBe(CRYPTO.auditInfo);
    expect(HKDF.auditChainInfo).toBe("tonacle-audit-chain-hmac");
    expect(HKDF.auditChainInfo).not.toBe(HKDF.auditInfo);
  });
});
