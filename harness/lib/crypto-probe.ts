import { createHash, hkdfSync } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  CRYPTO,
  CANARY_SECRET,
  CANARY_IBAN,
  TEST_MASTER_PASSPHRASE,
} from "./contract.js";
import { dbPath, hasSqliteHeader } from "./disk.js";
import { tryOpenSqlCipher } from "./sqlcipher.js";

/** Re-derive domain keys from the known test master (contract HKDF). */
export function deriveDomainKey(master: string, domain: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(master, "utf8"),
      Buffer.from(CRYPTO.hkdfSalt, "utf8"),
      Buffer.from(CRYPTO.domainInfo(domain), "utf8"),
      32,
    ),
  );
}

export function deriveAuditKey(master: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(master, "utf8"),
      Buffer.from(CRYPTO.hkdfSalt, "utf8"),
      Buffer.from(CRYPTO.auditInfo, "utf8"),
      32,
    ),
  );
}

/** SQLCipher key for product control.db — info `tonacle-control`. */
export function deriveControlKey(master: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(master, "utf8"),
      Buffer.from(CRYPTO.hkdfSalt, "utf8"),
      Buffer.from("tonacle-control", "utf8"),
      32,
    ),
  );
}

/** Product-distinct chain HMAC key (info tonacle-audit-chain-hmac). */
export function deriveAuditChainHmacKey(master: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(master, "utf8"),
      Buffer.from(CRYPTO.hkdfSalt, "utf8"),
      Buffer.from("tonacle-audit-chain-hmac", "utf8"),
      32,
    ),
  );
}

/** Prove SQLCipher key isolation across domain DB files. */
export function assertDistinctDomainKeys(
  dataDir: string,
  masterPassphrase: string,
): void {
  const healthPath = dbPath(dataDir, "health");
  const financePath = dbPath(dataDir, "finance");
  const healthKey = deriveDomainKey(masterPassphrase, "health");
  const financeKey = deriveDomainKey(masterPassphrase, "finance");

  const healthOk = tryOpenSqlCipher(healthPath, healthKey);
  if (!healthOk.ok) {
    throw new Error(`health.db did not open with health key: ${healthOk.error}`);
  }
  healthOk.db.close();

  // Cross-open BEFORE validating the peer key — catches shared-domain-key mutants
  // where finance.db is sealed with the health key.
  const cross = tryOpenSqlCipher(financePath, healthKey);
  if (cross.ok) {
    cross.db.close();
    throw new Error("finance.db opened with health key — domain key isolation broken");
  }

  const financeOk = tryOpenSqlCipher(financePath, financeKey);
  if (!financeOk.ok) {
    throw new Error(`finance.db did not open with finance key: ${financeOk.error}`);
  }
  financeOk.db.close();

  const cross2 = tryOpenSqlCipher(healthPath, financeKey);
  if (cross2.ok) {
    cross2.db.close();
    throw new Error("health.db opened with finance key — domain key isolation broken");
  }
}

/** No plaintext SQLite header and no obvious canaries in the raw file bytes. */
export function assertEncryptedAtRest(
  dataDir: string,
  name: "health" | "finance" | "home" | "docs" | "audit",
): void {
  const bytes = readFileSync(dbPath(dataDir, name));
  if (hasSqliteHeader(bytes)) {
    throw new Error(`${name}.db exposes plaintext SQLite header`);
  }
  const asText = bytes.toString("utf8");
  for (const needle of [CANARY_SECRET, CANARY_IBAN, TEST_MASTER_PASSPHRASE, "raw_notes"]) {
    if (asText.includes(needle)) {
      throw new Error(`${name}.db contains plaintext needle ${needle}`);
    }
  }
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}
