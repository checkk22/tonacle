import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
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

export function sealJson(key: Buffer, value: unknown): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from(CRYPTO.magic, "utf8"), nonce, enc, tag]);
}

export function openSealedJson<T>(key: Buffer, buf: Buffer): T {
  const magic = Buffer.from(CRYPTO.magic, "utf8");
  if (!buf.subarray(0, magic.length).equals(magic)) {
    throw new Error("bad magic");
  }
  const nonce = buf.subarray(magic.length, magic.length + 12);
  const rest = buf.subarray(magic.length + 12);
  const tag = rest.subarray(rest.length - 16);
  const data = rest.subarray(0, rest.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]);
  return JSON.parse(plain.toString("utf8")) as T;
}

export function hmacHex(key: Buffer, payload: string): string {
  return createHmac("sha256", key).update(payload, "utf8").digest("hex");
}

export function sha256Hex(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function newToken(prefix: string): { token: string; token_id: string } {
  const token_id = `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const token = `${prefix}_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;
  return { token, token_id };
}
