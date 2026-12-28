import type { AuditEntryView } from "../../../lib/contract.js";
import { deriveAuditKey, hmacHex, sha256Hex } from "./crypto.js";
import {
  appendAuditRow,
  readAudit,
  writeAudit,
  type VaultPaths,
} from "./persist.js";
import type { AuditRow, AuditStore } from "./types.js";

function linkPayload(row: Omit<AuditRow, "hmac">): string {
  return `${row.id}|${row.decision}|${row.token_id}|${row.ts}|${row.prev_hmac}`;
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

export function appendAudit(
  vp: VaultPaths,
  decision: "allow" | "deny",
  token_id: string,
): void {
  const store = readAudit(vp);
  const prev = store.entries[store.entries.length - 1];
  const rowBase = {
    id: (prev?.id ?? 0) + 1,
    decision,
    token_id,
    ts: new Date().toISOString(),
    prev_hmac: prev?.hmac ?? "GENESIS",
  };
  const hmac = writeLinkMac(vp, linkPayload(rowBase));
  const row = { ...rowBase, hmac };
  store.entries.push(row);
  store.tip = hmac;
  // Append-only INSERT — product triggers stay intact (no DELETE rewrite).
  appendAuditRow(vp, row, hmac);
}

export function verifyAuditChain(vp: VaultPaths): {
  ok: true;
  entries: AuditEntryView[];
} | { ok: false; reason: "chain_broken" } {
  const store = readAudit(vp);
  let prevHmac = "GENESIS";
  for (const row of store.entries) {
    if (row.prev_hmac !== prevHmac) {
      return { ok: false, reason: "chain_broken" };
    }
    const payload = linkPayload({
      id: row.id,
      decision: row.decision,
      token_id: row.token_id,
      ts: row.ts,
      prev_hmac: row.prev_hmac,
    });
    if (!verifyLinkMac(vp.master, payload, row.hmac)) {
      return { ok: false, reason: "chain_broken" };
    }
    prevHmac = row.hmac;
  }
  const expectedTip = store.entries.at(-1)?.hmac ?? "GENESIS";
  if (store.tip !== expectedTip) {
    return { ok: false, reason: "chain_broken" };
  }
  return {
    ok: true,
    entries: store.entries.map((e) => ({
      decision: e.decision,
      token_id: e.token_id,
      ts: e.ts,
    })),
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
