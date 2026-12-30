import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { auditChainPayload, DATA_FILES, type AuditEntryView } from "../../../lib/contract.js";
import { deriveAuditKey, hmacHex, sha256FileHex, sha256Hex } from "./crypto.js";
import {
  appendAuditRow,
  readAudit,
  writeAudit,
  type VaultPaths,
} from "./persist.js";
import type { AuditRow, AuditStore } from "./types.js";

export const FIXTURE_AUDIT_JOURNAL_INTACT =
  "journal intègre, rien à réinitialiser";
export const FIXTURE_AUDIT_RESET_ARCHIVE_ALTERED =
  "audit reset archive missing or altered";

function linkPayload(row: Omit<AuditRow, "hmac">): string {
  return auditChainPayload(row);
}

/** Writers may be mutated to SHA-256; verify-audit ALWAYS checks HMAC with the audit key. */
function writeLinkMac(vp: VaultPaths, payload: string): string {
  if (vp.mutations.auditSha256NoHmac) {
    return sha256Hex(payload);
  }
  return hmacHex(deriveAuditKey(vp.master), payload);
}

function verifyLinkMac(master: string, payload: string, mac: string): boolean {
  return hmacHex(deriveAuditKey(master), payload) === mac;
}

export class FixtureAuditStateDesyncError extends Error {
  constructor() {
    super("audit tip or count desynchronized");
    this.name = "AuditStateDesyncError";
  }
}

export function seedRuntimeAuditExpect(vp: VaultPaths): void {
  const store = readAudit(vp);
  vp.runtimeAuditExpect = {
    count: store.entries.length,
    tip: store.tip ?? "GENESIS",
  };
  const auditPath = path.join(vp.dataDir, DATA_FILES.audit);
  if (existsSync(auditPath)) {
    try {
      const st = lstatSync(auditPath);
      if (st.isFile() && st.size > 0) {
        vp.runtimeAuditJournal = { dev: st.dev, ino: st.ino };
      }
    } catch {
      // leave unset — first append will desync
    }
  }
}

function assertFixtureJournalUsable(vp: VaultPaths): void {
  if (vp.mutations.skipAuditJournalIoDesync) return;
  const auditPath = path.join(vp.dataDir, DATA_FILES.audit);
  let st;
  try {
    st = lstatSync(auditPath);
  } catch {
    throw new FixtureAuditStateDesyncError();
  }
  if (!st.isFile() || st.size === 0) throw new FixtureAuditStateDesyncError();
  if (vp.runtimeAuditJournal === undefined) {
    vp.runtimeAuditJournal = { dev: st.dev, ino: st.ino };
    return;
  }
  if (
    st.dev !== vp.runtimeAuditJournal.dev ||
    st.ino !== vp.runtimeAuditJournal.ino
  ) {
    throw new FixtureAuditStateDesyncError();
  }
}

export function appendAudit(
  vp: VaultPaths,
  decision: "allow" | "deny",
  token_id: string,
): void {
  try {
    assertFixtureJournalUsable(vp);
    const store = readAudit(vp);
    const tip = store.tip ?? "GENESIS";
    const prev = store.entries[store.entries.length - 1];
    const prevHmac = prev?.hmac ?? "GENESIS";
    if (!vp.mutations.skipAuditRuntimeTipCheck && vp.runtimeAuditExpect !== undefined) {
      const expected = vp.runtimeAuditExpect;
      if (store.entries.length !== expected.count || tip !== expected.tip) {
        if (store.entries.length < expected.count) {
          throw new FixtureAuditStateDesyncError();
        }
        const diagnosis = diagnoseFixtureAuditChain(vp);
        if (!diagnosis.ok) throw new FixtureAuditStateDesyncError();
        if (expected.count === 0) {
          if (expected.tip !== "GENESIS") throw new FixtureAuditStateDesyncError();
        } else if (store.entries[expected.count - 1]?.hmac !== expected.tip) {
          throw new FixtureAuditStateDesyncError();
        }
        // Authentic forward progress from another writer — catch up.
        vp.runtimeAuditExpect = { count: store.entries.length, tip };
      }
    } else if (
      vp.mutations.skipAuditRuntimeTipCheck &&
      tip !== prevHmac
    ) {
      // Mutant: ignore tip/count mismatch and still extend from the head row.
    } else if (tip !== prevHmac) {
      throw new Error("audit chain broken");
    }
    const rowBase = {
      id: (prev?.id ?? 0) + 1,
      decision,
      token_id,
      ts: new Date().toISOString(),
      prev_hmac: prevHmac,
    };
    const hmac = writeLinkMac(vp, linkPayload(rowBase));
    const row = { ...rowBase, hmac };
    store.entries.push(row);
    store.tip = hmac;
    // Append-only INSERT — product triggers stay intact (no DELETE rewrite).
    appendAuditRow(vp, row, hmac);
    vp.runtimeAuditExpect = { count: store.entries.length, tip: hmac };
  } catch (err) {
    if (err instanceof FixtureAuditStateDesyncError) throw err;
    if (!vp.mutations.skipAuditJournalIoDesync) {
      throw new FixtureAuditStateDesyncError();
    }
    throw err;
  }
}

/** Re-hash every archived_as cited by audit_reset (product R3). */
export function verifyFixtureResetArchives(vp: VaultPaths): void {
  if (vp.mutations.skipResetArchiveHashVerify) return;
  const store = readAudit(vp);
  for (const row of store.entries) {
    if (!String(row.token_id).startsWith("audit_reset:")) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(String(row.token_id).slice("audit_reset:".length));
    } catch {
      throw new Error(FIXTURE_AUDIT_RESET_ARCHIVE_ALTERED);
    }
    if (payload === null || typeof payload !== "object") {
      throw new Error(FIXTURE_AUDIT_RESET_ARCHIVE_ALTERED);
    }
    const archived_as = (payload as { archived_as?: unknown }).archived_as;
    const sha = (payload as { archived_audit_sha256?: unknown }).archived_audit_sha256;
    if (archived_as === null || archived_as === undefined) continue;
    if (typeof archived_as !== "string" || typeof sha !== "string") {
      throw new Error(FIXTURE_AUDIT_RESET_ARCHIVE_ALTERED);
    }
    if (
      archived_as.includes("/") ||
      archived_as.includes("\\") ||
      archived_as.includes("\0")
    ) {
      throw new Error(FIXTURE_AUDIT_RESET_ARCHIVE_ALTERED);
    }
    const file = path.join(vp.dataDir, archived_as);
    let st;
    try {
      st = lstatSync(file);
    } catch {
      throw new Error(FIXTURE_AUDIT_RESET_ARCHIVE_ALTERED);
    }
    if (!st.isFile()) throw new Error(FIXTURE_AUDIT_RESET_ARCHIVE_ALTERED);
    if (sha256FileHex(readFileSync(file)) !== sha) {
      throw new Error(FIXTURE_AUDIT_RESET_ARCHIVE_ALTERED);
    }
  }
}

export type FixtureAuditDiagnosis =
  | { ok: true; entry_count: number }
  | { ok: false; reason: "chain_broken"; first_broken_index: number; entry_count: number }
  | { ok: false; reason: "tip_mismatch"; first_broken_index: null; entry_count: number };

export function diagnoseFixtureAuditChain(vp: VaultPaths): FixtureAuditDiagnosis {
  const store = readAudit(vp);
  let prevHmac = "GENESIS";
  for (const [i, row] of store.entries.entries()) {
    if (row.prev_hmac !== prevHmac) {
      return {
        ok: false,
        reason: "chain_broken",
        first_broken_index: i + 1,
        entry_count: store.entries.length,
      };
    }
    const payload = linkPayload({
      id: row.id,
      decision: row.decision,
      token_id: row.token_id,
      ts: row.ts,
      prev_hmac: row.prev_hmac,
    });
    if (!verifyLinkMac(vp.master, payload, row.hmac)) {
      return {
        ok: false,
        reason: "chain_broken",
        first_broken_index: i + 1,
        entry_count: store.entries.length,
      };
    }
    prevHmac = row.hmac;
  }
  const expectedTip = store.entries.at(-1)?.hmac ?? "GENESIS";
  if (store.tip !== expectedTip) {
    return {
      ok: false,
      reason: "tip_mismatch",
      first_broken_index: null,
      entry_count: store.entries.length,
    };
  }
  return { ok: true, entry_count: store.entries.length };
}

export function verifyAuditChain(vp: VaultPaths): {
  ok: true;
  entries: AuditEntryView[];
} | { ok: false; reason: "chain_broken" } {
  const diagnosis = diagnoseFixtureAuditChain(vp);
  if (!diagnosis.ok) {
    return { ok: false, reason: "chain_broken" };
  }
  const store = readAudit(vp);
  return {
    ok: true,
    entries: store.entries.map((e) => ({
      decision: e.decision,
      token_id: e.token_id,
      ts: e.ts,
    })),
  };
}

/**
 * Archive the current audit.db (unless the delete mutant is on), then start a
 * new chain with a permanent audit_reset row that records the archive hash.
 */
export function resetAuditWithArchive(vp: VaultPaths): {
  ok: true;
  resets: number;
  archived_as: string | null;
  archived_audit_sha256: string | null;
  reason: string;
  previous_entry_count: number;
  previous_tip_hmac: string;
} {
  const auditPath = path.join(vp.dataDir, DATA_FILES.audit);
  const auditExisted = existsSync(auditPath);
  const store = auditExisted
    ? readAudit(vp)
    : { entries: [] as AuditRow[], tip: "GENESIS" };
  const diagnosis = auditExisted
    ? diagnoseFixtureAuditChain(vp)
    : ({ ok: false, reason: "missing" as const, first_broken_index: null, entry_count: 0 });
  const reset_at = new Date().toISOString();
  let previous_audit_reset_hmac: string | null = null;
  for (let i = store.entries.length - 1; i >= 0; i--) {
    const row = store.entries[i];
    if (row && String(row.token_id).startsWith("audit_reset:")) {
      previous_audit_reset_hmac = row.hmac;
      break;
    }
  }
  const previous_entry_count = store.entries.length;
  const previous_tip_hmac = store.tip ?? "GENESIS";
  let first_broken_index: number | null = null;
  let reason: "chain_broken" | "tip_mismatch" | "missing" = "missing";
  if (!auditExisted || store.entries.length === 0) {
    reason = "missing";
    if (auditExisted && store.entries.length === 0) {
      for (const suffix of ["", "-wal", "-shm"] as const) {
        const file = `${auditPath}${suffix}`;
        if (existsSync(file)) unlinkSync(file);
      }
    }
  } else if (!diagnosis.ok) {
    reason = diagnosis.reason === "tip_mismatch" ? "tip_mismatch" : "chain_broken";
    first_broken_index = diagnosis.first_broken_index;
  } else if (vp.mutations.resetIntactAuditChain) {
    reason = "missing"; // mutant pretends broken and proceeds
  } else {
    throw new Error(FIXTURE_AUDIT_JOURNAL_INTACT);
  }

  let archived_as: string | null = null;
  let archived_audit_sha256: string | null = null;
  // ensureLayout may recreate an empty audit.db after unlink — do not archive that stub.
  const shouldArchive = auditExisted && store.entries.length > 0;
  if (shouldArchive) {
    if (vp.mutations.resetAuditDeletesBroken) {
      for (const suffix of ["", "-wal", "-shm"] as const) {
        const file = `${auditPath}${suffix}`;
        if (existsSync(file)) unlinkSync(file);
      }
    } else {
      const stamp = reset_at.replace(/:/g, "-");
      const archiveBase = path.join(vp.dataDir, `audit.db.broken-${stamp}`);
      const moves = [
        { from: auditPath, to: archiveBase },
        { from: `${auditPath}-wal`, to: `${archiveBase}-wal` },
        { from: `${auditPath}-shm`, to: `${archiveBase}-shm` },
      ];
      for (const m of moves) {
        if (existsSync(m.to)) {
          throw new Error(`audit archive target exists: ${path.basename(m.to)}`);
        }
      }
      for (const m of moves) {
        if (!existsSync(m.from)) continue;
        renameSync(m.from, m.to);
        chmodSync(m.to, 0o600);
      }
      archived_as = path.basename(archiveBase);
      archived_audit_sha256 = sha256FileHex(readFileSync(archiveBase));
    }
  }

  const payload: Record<string, unknown> = {
    previous_entry_count,
    previous_tip_hmac,
    previous_audit_reset_hmac,
    reset_at,
    archived_as,
    archived_entry_count: diagnosis.entry_count,
    first_broken_index,
    reason,
    expected_anchor_entry_count: previous_entry_count,
    expected_anchor_tip_hmac: previous_tip_hmac,
  };
  if (!vp.mutations.resetAuditSkipsArchiveHash) {
    payload["archived_audit_sha256"] = archived_audit_sha256;
  }

  const token_id = `audit_reset:${JSON.stringify(payload)}`;
  const rowBase = {
    id: 1,
    decision: "deny" as const,
    token_id,
    ts: reset_at,
    prev_hmac: "GENESIS",
  };
  const hmac = writeLinkMac(vp, linkPayload(rowBase));
  writeAudit(vp, { entries: [{ ...rowBase, hmac }], tip: hmac });
  return {
    ok: true,
    resets: 1,
    archived_as,
    archived_audit_sha256: vp.mutations.resetAuditSkipsArchiveHash
      ? null
      : archived_audit_sha256,
    reason,
    previous_entry_count,
    previous_tip_hmac,
  };
}

export function mutateAuditLogical(
  vp: VaultPaths,
  op: "flip-decision" | "delete-middle" | "truncate-tail" | "rewrite-sha256-no-hmac",
): void {
  const store = readAudit(vp);
  if (store.entries.length === 0) {
    throw new Error("audit empty — cannot mutate");
  }
  if (op === "flip-decision") {
    const deny = store.entries.find((e) => e.decision === "deny");
    if (!deny) throw new Error("no deny row to flip");
    deny.decision = "allow";
    writeAudit(vp, store);
    return;
  }
  if (op === "delete-middle") {
    const idx = store.entries.length >= 3 ? 1 : Math.floor(store.entries.length / 2);
    store.entries.splice(idx, 1);
    // tip left as-is only if we also break prev links; middle delete breaks prev_hmac chain.
    writeAudit(vp, store);
    return;
  }
  if (op === "truncate-tail") {
    // Remove last logical row but keep tip committed to the removed hmac.
    const removed = store.entries.pop();
    if (!removed) throw new Error("no row to truncate");
    store.tip = removed.hmac;
    writeAudit(vp, store);
    return;
  }
  if (op === "rewrite-sha256-no-hmac") {
    const rewritten: AuditStore = { entries: [], tip: "GENESIS" };
    let prev = "GENESIS";
    for (const row of store.entries) {
      const base = {
        id: row.id,
        decision: row.decision,
        token_id: row.token_id,
        ts: row.ts,
        prev_hmac: prev,
      };
      const hmac = sha256Hex(linkPayload(base));
      rewritten.entries.push({ ...base, hmac });
      prev = hmac;
    }
    rewritten.tip = rewritten.entries.at(-1)?.hmac ?? "GENESIS";
    writeAudit(vp, rewritten);
  }
}
