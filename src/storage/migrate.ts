import type { SealedSqlCipherDb } from "./sqlcipher.js";
import {
  auditMigrationSql,
  domainMigrationSql,
} from "./migrations/load.js";

export { auditMigrationSql, domainMigrationSql };

export function applyDomainMigration(db: SealedSqlCipherDb): void {
  db.applyTrustedMigration(domainMigrationSql());
}

export function applyAuditMigration(db: SealedSqlCipherDb): void {
  db.applyTrustedMigration(auditMigrationSql());
}

/** Columns the harness mutates/reads on audit.db (B5). */
export const AUDIT_ENTRIES_COLUMNS = [
  "id",
  "decision",
  "token_id",
  "ts",
  "prev_hmac",
  "hmac",
] as const;
