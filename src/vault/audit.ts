import { createHmac, timingSafeEqual } from "node:crypto";
import {
  AUDIT_GENESIS,
  auditChainPayload,
  type AuditEntry,
  type AuditEntryView,
  type AuditVerifyFail,
  type AuditVerifyOk,
} from "../contracts/audit.js";
import type { AuditWriterPort } from "../contracts/ports.js";
import type { SealedSqlCipherDb } from "../storage/sqlcipher.js";

export type AuditLog = AuditWriterPort & {
  /** Synchronous append, usable inside another database's transaction. */
  appendNow(entry: AuditEntryView): AuditEntryView;
  verify(): AuditVerifyOk | AuditVerifyFail;
};

const view = ({ decision, token_id, ts }: AuditEntry) => ({ decision, token_id, ts });

export function openAuditLog(db: SealedSqlCipherDb, macKey: Uint8Array): AuditLog {
  const mac = (entry: Omit<AuditEntry, "hmac">) =>
    createHmac("sha256", macKey).update(auditChainPayload(entry)).digest("hex");
  const authentic = (entry: AuditEntry) => {
    const expected = Buffer.from(mac(entry));
    const actual = Buffer.from(String(entry.hmac));
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };
  db.initAuditTip(AUDIT_GENESIS);

  const appendNow = ({ decision, token_id, ts }: AuditEntryView): AuditEntryView => {
      db.appendAuditEntry((head, tip) => {
        const prev_hmac = head?.hmac ?? AUDIT_GENESIS;
        // Refuse to extend a tampered chain: appending would overwrite the tip.
        if (tip !== prev_hmac || (head && !authentic(head))) {
          throw new Error("audit chain broken");
        }
        const entry = { id: (head?.id ?? 0) + 1, decision, token_id, ts, prev_hmac };
        return { ...entry, hmac: mac(entry) };
      });
      return { decision, token_id, ts };
  };

  return {
    appendNow,
    async append(entry) {
      return appendNow(entry);
    },
    verify() {
      const { rows, tip } = db.readAuditSnapshot();
      let prev: string = AUDIT_GENESIS;
      for (const [i, row] of rows.entries()) {
        if (row.id !== i + 1 || row.prev_hmac !== prev || !authentic(row)) {
          return { ok: false, reason: "chain_broken" };
        }
        prev = row.hmac;
      }
      if (tip !== prev) return { ok: false, reason: "chain_broken" };
      return { ok: true, entries: rows.map(view) };
    },
  };
}
