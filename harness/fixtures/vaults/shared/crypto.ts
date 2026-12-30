import { createHmac, createHash, hkdfSync, randomUUID } from "node:crypto";
import { CRYPTO } from "../../../lib/contract.js";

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

/** SQLCipher key pragma value: x'<hex>' */
export function sqlcipherKeyPragma(key: Buffer): string {
  return `key="x'${key.toString("hex")}'"`;
}

export function hmacHex(key: Buffer, payload: string): string {
  return createHmac("sha256", key).update(payload, "utf8").digest("hex");
}

export function sha256Hex(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function sha256FileHex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function newToken(prefix: string): { token: string; token_id: string } {
  const token_id = `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const token = `${prefix}_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;
  return { token, token_id };
}
