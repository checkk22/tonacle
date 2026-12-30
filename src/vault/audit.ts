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

export type AuditAnchor = { entry_count: number; tip_hmac: string };

/**
 * Compare the log to the control-db witness.
 * `repair` advances a witness left one entry behind by a crash after the
 * audit commit. verify-audit passes repair=false and stays read-only.
 */
export function auditChainAuthentic(
  db: SealedSqlCipherDb,
  macKey: Uint8Array,
): boolean {
  const mac = (entry: Omit<AuditEntry, "hmac">) =>
    createHmac("sha256", macKey).update(auditChainPayload(entry)).digest("hex");
  const { rows, tip } = db.readAuditSnapshot();
  let prev: string = AUDIT_GENESIS;
  for (const [i, row] of rows.entries()) {
    const expected = Buffer.from(mac(row));
    const actual = Buffer.from(String(row.hmac));
    if (
      row.id !== i + 1 ||
      row.prev_hmac !== prev ||
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    ) {
      return false;
    }
    prev = row.hmac;
  }
  return tip === prev;
}

export function auditMatchesAnchor(
  db: SealedSqlCipherDb,
  anchor: AuditAnchor | undefined,
  authenticChain: boolean,
): "match" | "recover" | "broken" {
  if (anchor === undefined) return "broken";
  const state = db.auditLogState();
  const tip = state.tip ?? AUDIT_GENESIS;
  if (state.count === anchor.entry_count && tip === anchor.tip_hmac) return "match";
  if (
    authenticChain &&
    state.count === anchor.entry_count + 1 &&
    tip !== anchor.tip_hmac
  ) {
    return "recover";
  }
  return "broken";
}

export function openAuditLog(
  db: SealedSqlCipherDb,
  macKey: Uint8Array,
  control: SealedSqlCipherDb,
  opts: { seedTip?: boolean; repairAnchor?: boolean } = {},
): AuditLog {
  const mac = (entry: Omit<AuditEntry, "hmac">) =>
    createHmac("sha256", macKey).update(auditChainPayload(entry)).digest("hex");
  const authentic = (entry: AuditEntry) => {
    const expected = Buffer.from(mac(entry));
    const actual = Buffer.from(String(entry.hmac));
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };
  if (opts.seedTip !== false) db.initAuditTip(AUDIT_GENESIS);

  const appendNow = ({ decision, token_id, ts }: AuditEntryView): AuditEntryView => {
      // Log first: the append is the durable record, written before any data return.
      // The anchor follows in control.db. The two files cannot share a transaction
      // (ATTACH stays unavailable on the sealed handle). A crash between them leaves
      // a verified chain one entry ahead of the witness, which open repairs.
      // The opposite order would make that crash look like a truncated log.
      db.appendAuditEntry((head, tip) => {
        const prev_hmac = head?.hmac ?? AUDIT_GENESIS;
        // Refuse to extend a tampered chain: appending would overwrite the tip.
        if (tip !== prev_hmac || (head && !authentic(head))) {
          throw new Error("audit chain broken");
        }
        const entry = { id: (head?.id ?? 0) + 1, decision, token_id, ts, prev_hmac };
        return { ...entry, hmac: mac(entry) };
      });
      const state = db.auditLogState();
      if (state.tip === undefined) throw new Error("audit tip missing");
      control.writeAuditAnchor(state.count, state.tip);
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
      const relation = auditMatchesAnchor(db, control.readAuditAnchor(), true);
      if (relation === "broken") return { ok: false, reason: "chain_broken" };
      if (relation === "recover" && opts.repairAnchor !== false) {
        const state = db.auditLogState();
        if (state.tip === undefined) return { ok: false, reason: "chain_broken" };
        control.writeAuditAnchor(state.count, state.tip);
      }
      return { ok: true, entries: rows.map(view) };
    },
  };
}
