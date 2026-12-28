import { createDecipheriv, createHash, hkdfSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { CRYPTO } from "./contract.js";
import { dbPath } from "./disk.js";

/** Derive the same domain key the contract mandates (for black-box isolation probes). */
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

/**
 * Attempt to decrypt a domain DB file with a given key.
 * Returns ok:false when magic/auth tag fails (expected for cross-domain keys).
 */
export function tryDecryptDbFile(
  filePath: string,
  key: Buffer,
): { ok: true; plaintext: Buffer } | { ok: false; error: string } {
  const buf = readFileSync(filePath);
  const magic = Buffer.from(CRYPTO.magic, "utf8");
  if (buf.length < magic.length + 12 + 16) {
    return { ok: false, error: "file too short" };
  }
  if (!buf.subarray(0, magic.length).equals(magic)) {
    return { ok: false, error: "bad magic" };
  }
  const nonce = buf.subarray(magic.length, magic.length + 12);
  const ciphertext = buf.subarray(magic.length + 12);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    const tag = ciphertext.subarray(ciphertext.length - 16);
    const data = ciphertext.subarray(0, ciphertext.length - 16);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]);
    return { ok: true, plaintext: plain };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Prove health-derived key cannot open finance.db. */
export function assertHealthKeyCannotOpenFinance(
  dataDir: string,
  masterPassphrase: string,
): void {
  const healthKey = deriveDomainKey(masterPassphrase, "health");
  const financePath = dbPath(dataDir, "finance");
  const opened = tryDecryptDbFile(financePath, healthKey);
  if (opened.ok) {
    throw new Error("health domain key decrypted finance.db — key isolation broken");
  }
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}
