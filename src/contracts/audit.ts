import { z } from "zod";

export const AUDIT_DECISIONS = ["allow", "deny"] as const;
export type AuditDecision = (typeof AUDIT_DECISIONS)[number];

/**
 * Audit entry — no cleartext business payload.
 * Written only by the gateway into a separate `audit.db`.
 */
export type AuditEntry = {
  readonly id: number;
  readonly decision: AuditDecision;
  readonly token_id: string;
  readonly ts: string;
  readonly prev_hmac: string;
  readonly hmac: string;
};

export type AuditEntryView = {
  readonly decision: AuditDecision;
  readonly token_id: string;
  readonly ts: string;
};

export const AuditEntryViewSchema = z.object({
  decision: z.enum(AUDIT_DECISIONS),
  token_id: z.string(),
  ts: z.string(),
});

export type AuditVerifyOk = {
  readonly ok: true;
  readonly entries: AuditEntryView[];
  /** Non-decreasing declared audit-reset count from control.db. */
  readonly resets: number;
};
export type AuditVerifyFail = {
  readonly ok: false;
  readonly reason: "chain_broken";
};

export const AUDIT_GENESIS = "GENESIS" as const;

/**
 * HMAC-SHA256 chain payload — length-prefixed UTF-8 fields.
 * Unambiguous when `token_id` (or any field) contains `|`.
 */
export function auditChainPayload(entry: {
  id: number;
  decision: AuditDecision;
  token_id: string;
  ts: string;
  prev_hmac: string;
}): string {
  return [String(entry.id), entry.decision, entry.token_id, entry.ts, entry.prev_hmac]
    .map((field) => `${Buffer.byteLength(field, "utf8")}:${field}`)
    .join("|");
}
