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

/** Tip/count on disk no longer match what this process last wrote or opened. */
export class AuditStateDesyncError extends Error {
  constructor() {
    super("audit tip or count desynchronized");
    this.name = "AuditStateDesyncError";
  }
}

export type AuditLog = AuditWriterPort & {
  /** Synchronous append, usable inside another database's transaction. */
  appendNow(entry: AuditEntryView): AuditEntryView;
  verify(): AuditVerifyOk | AuditVerifyFail;
};

const view = ({ decision, token_id, ts }: AuditEntry) => ({ decision, token_id, ts });

const RESET_HMAC_RE = /^[0-9a-f]{64}$/;

/**
 * After a declared reset the log starts with one `audit_reset` whose payload
 * records `previous_audit_reset_hmac` (null on the first reset). Later appends
 * keep that first row. Tampering the recorded HMAC without recomputing the
 * entry HMAC is already a chain break; a well-formed payload is still required
 * so a forged-but-HMAC'd row cannot drop the cryptographic link field.
 */
function resetChainLooksIntact(
  rows: readonly AuditEntry[],
  resets: number,
): boolean {
  if (resets <= 0) return true;
  const first = rows[0];
  if (first === undefined || !String(first.token_id).startsWith("audit_reset:")) {
    return false;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(String(first.token_id).slice("audit_reset:".length));
  } catch {
    return false;
  }
  if (payload === null || typeof payload !== "object") return false;
  const hmac = (payload as { previous_audit_reset_hmac?: unknown }).previous_audit_reset_hmac;
  // First reset has no previous HMAC. A later reset after a wiped log also
  // stores null because the previous audit_reset row could not be read.
  if (hmac === null) return true;
  if (resets === 1) return false;
  return typeof hmac === "string" && RESET_HMAC_RE.test(hmac);
}

export type AuditAnchor = {
  entry_count: number;
  tip_hmac: string;
  reset_count: number;
};

/**
 * Maximum number of audit entries the open path will catch up when the
 * control anchor lags a verified chain (including from a 0/GENESIS anchor).
 * 2 covers a single crash between the audit commit and the anchor write,
 * plus one spare, without accepting a long forged tail.
 */
export const MAX_ANCHOR_RECOVER = 2;

export type AuditChainDiagnosis =
  | { authentic: true; entry_count: number }
  | {
      authentic: false;
      reason: "chain_broken";
      first_broken_index: number;
      entry_count: number;
    }
  | {
      authentic: false;
      reason: "tip_mismatch";
      first_broken_index: null;
      entry_count: number;
    };

/**
 * Walk the audit log and report the first broken link (1-based index) when a
 * middle entry was altered without recomputing HMACs.
 */
export function diagnoseAuditChain(
  db: SealedSqlCipherDb,
  macKey: Uint8Array,
): AuditChainDiagnosis {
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
      return {
        authentic: false,
        reason: "chain_broken",
        first_broken_index: i + 1,
        entry_count: rows.length,
      };
    }
    prev = row.hmac;
  }
  // A freshly migrated log may not have seeded tip yet; treat missing as GENESIS.
  if ((tip ?? AUDIT_GENESIS) !== prev) {
    return {
      authentic: false,
      reason: "tip_mismatch",
      first_broken_index: null,
      entry_count: rows.length,
    };
  }
  return { authentic: true, entry_count: rows.length };
}

/**
 * Compare the log to the control-db witness.
 * Always requires the HMAC of entry `anchor.entry_count` (or GENESIS when
 * count is 0) to equal `anchor.tip_hmac`. Catch-up is allowed only when the
 * chain is authentic and the gap is in 1..MAX_ANCHOR_RECOVER.
 */
export function auditChainAuthentic(
  db: SealedSqlCipherDb,
  macKey: Uint8Array,
): boolean {
  return diagnoseAuditChain(db, macKey).authentic;
}

export function anchoredPrefixMatches(
  db: SealedSqlCipherDb,
  anchor: AuditAnchor,
): boolean {
  if (anchor.entry_count === 0) return anchor.tip_hmac === AUDIT_GENESIS;
  const { rows } = db.readAuditSnapshot();
  if (rows.length < anchor.entry_count) return false;
  return rows[anchor.entry_count - 1]?.hmac === anchor.tip_hmac;
}

export function auditMatchesAnchor(
  db: SealedSqlCipherDb,
  anchor: AuditAnchor | undefined,
  authenticChain: boolean,
): "match" | "recover" | "broken" {
  if (anchor === undefined) return "broken";
  if (!anchoredPrefixMatches(db, anchor)) return "broken";
  const state = db.auditLogState();
  const tip = state.tip ?? AUDIT_GENESIS;
  // Tip + count alone are not enough: a middle link can be altered without
  // touching the tip HMAC. Match requires a fully authentic chain.
  if (state.count === anchor.entry_count && tip === anchor.tip_hmac) {
    return authenticChain ? "match" : "broken";
  }
  const gap = state.count - anchor.entry_count;
  if (authenticChain && gap >= 1 && gap <= MAX_ANCHOR_RECOVER) {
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

  /** Once an anchor write fails after a durable audit row, refuse more audited ops. */
  let fenceWrites = false;

  // In-process expectation: rollback/rewrite is a desync. Authentic forward
  // progress from another process (e.g. admin import while serve runs) is
  // caught up; a truncated or sideways tip/count is not.
  const opened = db.auditLogState();
  let expectedCount = opened.count;
  let expectedTip = opened.tip ?? AUDIT_GENESIS;

  const syncExpectationOrDesync = (head: AuditEntry | undefined, tip: string | undefined) => {
    const diskCount = head?.id ?? 0;
    const diskTip = tip ?? AUDIT_GENESIS;
    if (diskCount === expectedCount && diskTip === expectedTip) return;
    if (diskCount < expectedCount) throw new AuditStateDesyncError();
    // Forward only when the chain is authentic and our expected tip is still
    // the HMAC at the expected index (prefix intact).
    if (!diagnoseAuditChain(db, macKey).authentic) throw new AuditStateDesyncError();
    if (expectedCount === 0) {
      if (expectedTip !== AUDIT_GENESIS) throw new AuditStateDesyncError();
    } else {
      const { rows } = db.readAuditSnapshot();
      if (rows[expectedCount - 1]?.hmac !== expectedTip) {
        throw new AuditStateDesyncError();
      }
    }
    expectedCount = diskCount;
    expectedTip = diskTip;
  };

  const appendNow = ({ decision, token_id, ts }: AuditEntryView): AuditEntryView => {
      if (fenceWrites) {
        throw new Error("audit writes blocked after anchor failure; restart required");
      }
      // Log first: the append is the durable record, written before any data return.
      // The anchor follows in control.db. The two files cannot share a transaction
      // (ATTACH stays unavailable on the sealed handle). A crash between them leaves
      // a verified chain ahead of the witness, which open repairs within a bound.
      // The opposite order would make that crash look like a truncated log.
      db.appendAuditEntry((head, tip) => {
        syncExpectationOrDesync(head, tip);
        const prev_hmac = head?.hmac ?? AUDIT_GENESIS;
        // Refuse to extend a tampered chain: appending would overwrite the tip.
        if (tip !== prev_hmac || (head && !authentic(head))) {
          throw new Error("audit chain broken");
        }
        const entry = { id: (head?.id ?? 0) + 1, decision, token_id, ts, prev_hmac };
        return { ...entry, hmac: mac(entry) };
      });
      const state = db.auditLogState();
      if (state.tip === undefined) {
        fenceWrites = true;
        throw new Error("audit tip missing");
      }
      try {
        control.writeAuditAnchor(state.count, state.tip);
      } catch (err) {
        fenceWrites = true;
        throw err;
      }
      expectedCount = state.count;
      expectedTip = state.tip;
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
      const anchor = control.readAuditAnchor();
      const relation = auditMatchesAnchor(db, anchor, true);
      if (relation === "broken") return { ok: false, reason: "chain_broken" };
      if (relation === "recover") {
        // verify-audit never writes; a lagging anchor is not ok until repaired.
        if (opts.repairAnchor === false) {
          return { ok: false, reason: "chain_broken" };
        }
        const state = db.auditLogState();
        if (state.tip === undefined) return { ok: false, reason: "chain_broken" };
        control.writeAuditAnchor(state.count, state.tip);
      }
      const resets = anchor?.reset_count ?? 0;
      if (!resetChainLooksIntact(rows, resets)) {
        return { ok: false, reason: "chain_broken" };
      }
      return {
        ok: true,
        entries: rows.map(view),
        resets,
      };
    },
  };
}
