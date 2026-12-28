import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { verifyAudit } from "./cli.js";
import { dbPath } from "./disk.js";

/**
 * Audit assertions go through admin verify-audit and/or intentional corruption
 * of the on-disk audit.db bytes (black-box: we flip bytes / truncate file).
 */

export async function expectAuditChainValid(opts: {
  dataDir: string;
  masterKeyFile: string;
}): Promise<void> {
  const result = await verifyAudit(opts);
  if (result.code !== 0) {
    throw new Error(`verify-audit failed: ${result.stderr || result.stdout}`);
  }
  const parsed = JSON.parse(result.stdout) as { ok: boolean; entries?: unknown[] };
  if (!parsed.ok) {
    throw new Error(`verify-audit reported ok=false: ${result.stdout}`);
  }
}

export async function expectAuditChainInvalid(opts: {
  dataDir: string;
  masterKeyFile: string;
}): Promise<void> {
  const result = await verifyAudit(opts);
  if (result.code === 0) {
    const parsed = JSON.parse(result.stdout) as { ok: boolean };
    if (parsed.ok) {
      throw new Error("verify-audit unexpectedly succeeded after tampering");
    }
  }
}

/** Corrupt decision field deny→allow in raw file bytes when present as plaintext UTF-8. */
export function corruptAuditDecisionDenyToAllow(dataDir: string): void {
  const p = dbPath(dataDir, "audit");
  if (!existsSync(p)) throw new Error("audit.db missing");
  const buf = Buffer.from(readFileSync(p));
  const from = Buffer.from("deny");
  const to = Buffer.from("allow");
  const idx = buf.indexOf(from);
  if (idx === -1) {
    // Encrypted DB: flip a mid-file byte to break HMAC chain detectably
    const pos = Math.min(64, buf.length - 1);
    buf[pos] = (buf[pos] ?? 0) ^ 0xff;
  } else {
    to.copy(buf, idx);
  }
  writeFileSync(p, buf);
}

export function deleteMiddleAuditBytes(dataDir: string): void {
  const p = dbPath(dataDir, "audit");
  const buf = readFileSync(p);
  if (buf.length < 32) throw new Error("audit.db too small to splice");
  const start = Math.floor(buf.length / 3);
  const end = start + Math.max(16, Math.floor(buf.length / 10));
  const next = Buffer.concat([buf.subarray(0, start), buf.subarray(end)]);
  writeFileSync(p, next);
}

export function truncateAuditTail(dataDir: string): void {
  const p = dbPath(dataDir, "audit");
  const buf = readFileSync(p);
  if (buf.length < 16) throw new Error("audit.db too small to truncate");
  writeFileSync(p, buf.subarray(0, buf.length - 16));
}

export function auditDbPath(dataDir: string): string {
  return path.join(dataDir, "audit.db");
}
