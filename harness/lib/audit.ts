import { verifyAudit, harnessAuditMutate } from "./cli.js";
import type { AuditEntryView, AuditVerifyFail, AuditVerifyOk } from "./contract.js";

export type AuditVerifyParsed = AuditVerifyOk | AuditVerifyFail;

/**
 * Parse verify-audit stdout. Non-JSON or crash-like output fails the test
 * (does not count as a successful invalidation proof).
 */
export function parseAuditVerifyOutput(stdout: string): AuditVerifyParsed {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new Error(`verify-audit did not return JSON: ${stdout}`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`verify-audit JSON not an object: ${stdout}`);
  }
  const o = parsed as Record<string, unknown>;
  if (o["ok"] === true) {
    if (!Array.isArray(o["entries"])) {
      throw new Error(`verify-audit ok=true missing entries[]: ${stdout}`);
    }
    return { ok: true, entries: o["entries"] as AuditEntryView[] };
  }
  if (o["ok"] === false) {
    if (o["reason"] !== "chain_broken") {
      throw new Error(`verify-audit ok=false must use reason=chain_broken: ${stdout}`);
    }
    return { ok: false, reason: "chain_broken" };
  }
  throw new Error(`verify-audit missing ok boolean: ${stdout}`);
}

export async function expectAuditChainValid(opts: {
  dataDir: string;
  masterKeyFile: string;
}): Promise<AuditVerifyOk> {
  const result = await verifyAudit(opts);
  if (result.code !== 0) {
    throw new Error(`verify-audit failed: ${result.stderr || result.stdout}`);
  }
  const parsed = parseAuditVerifyOutput(result.stdout);
  if (!parsed.ok) {
    throw new Error(`verify-audit reported ok=false: ${result.stdout}`);
  }
  return parsed;
}

export async function expectAuditChainInvalid(opts: {
  dataDir: string;
  masterKeyFile: string;
}): Promise<AuditVerifyFail> {
  const result = await verifyAudit(opts);
  if (result.code === 0) {
    throw new Error("verify-audit exited 0 after tampering — expected non-zero");
  }
  const parsed = parseAuditVerifyOutput(result.stdout);
  if (parsed.ok) {
    throw new Error("verify-audit unexpectedly ok=true after tampering");
  }
  if (parsed.reason !== "chain_broken") {
    throw new Error(`expected reason=chain_broken, got ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

export async function mutateAudit(
  opts: { dataDir: string; masterKeyFile: string },
  op: "flip-decision" | "delete-middle" | "truncate-tail" | "rewrite-sha256-no-hmac",
): Promise<void> {
  const result = await harnessAuditMutate({ ...opts, op });
  if (result.code !== 0) {
    throw new Error(`harness-audit-mutate ${op} failed: ${result.stderr || result.stdout}`);
  }
}

export function countDecisions(
  entries: AuditEntryView[],
  decision: "allow" | "deny",
): number {
  return entries.filter((e) => e.decision === decision).length;
}
