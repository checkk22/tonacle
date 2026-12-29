import { createHmac, randomUUID } from "node:crypto";
import {
  AUDIT_GENESIS,
  auditChainPayload,
  type AuditEntryView,
  type AuditVerifyFail,
  type AuditVerifyOk,
} from "../contracts/audit.js";
import type { AuditWriterPort } from "../contracts/ports.js";
import type { SealedSqlCipherDb } from "../storage/sqlcipher.js";

export function createAuditWriter(
  auditDb: SealedSqlCipherDb,
  chainHmacKey: Buffer,
): AuditWriterPort {
  return {
    async append(entry): Promise<AuditEntryView> {
      const rows = auditDb.selectAuditEntries();
      const prev = rows[rows.length - 1];
      const id = (prev?.id ?? 0) + 1;
      const ts = entry.ts;
      const prev_hmac = prev?.hmac ?? AUDIT_GENESIS;
      const payload = auditChainPayload({
        id,
        decision: entry.decision,
        token_id: entry.token_id,
        ts,
        prev_hmac,
      });
      const hmac = createHmac("sha256", chainHmacKey)
        .update(payload, "utf8")
        .digest("hex");
      auditDb.insertAuditEntry({
        id,
        decision: entry.decision,
        token_id: entry.token_id,
        ts,
        prev_hmac,
        hmac,
      });
      auditDb.setAuditTip(hmac);
      return {
        decision: entry.decision,
        token_id: entry.token_id,
        ts,
      };
    },
  };
}

export function verifyAuditChain(
  auditDb: SealedSqlCipherDb,
  chainHmacKey: Buffer,
): AuditVerifyOk | AuditVerifyFail {
  const rows = auditDb.selectAuditEntries();
  let prevHmac: string = AUDIT_GENESIS;
  for (const row of rows) {
    if (row.prev_hmac !== prevHmac) {
      return { ok: false, reason: "chain_broken" };
    }
    const payload = auditChainPayload({
      id: row.id,
      decision: row.decision,
      token_id: row.token_id,
      ts: row.ts,
      prev_hmac: row.prev_hmac,
    });
    const expected = createHmac("sha256", chainHmacKey)
      .update(payload, "utf8")
      .digest("hex");
    if (expected !== row.hmac) {
      return { ok: false, reason: "chain_broken" };
    }
    prevHmac = row.hmac;
  }
  const tip = auditDb.getAuditTip() ?? AUDIT_GENESIS;
  const expectedTip = rows.at(-1)?.hmac ?? AUDIT_GENESIS;
  if (tip !== expectedTip) {
    return { ok: false, reason: "chain_broken" };
  }
  return {
    ok: true,
    entries: rows.map((e) => ({
      decision: e.decision,
      token_id: e.token_id,
      ts: e.ts,
    })),
  };
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function newRecordId(): string {
  return randomUUID();
}
