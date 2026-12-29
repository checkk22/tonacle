import type { SealedSqlCipherDb } from "./sqlcipher.js";
import {
  auditMigrationSql,
  controlMigrationSql,
  domainMigrationSql,
} from "./migrations/load.js";

export { auditMigrationSql, controlMigrationSql, domainMigrationSql };

export function applyDomainMigration(db: SealedSqlCipherDb): void {
  db.applyTrustedMigration(domainMigrationSql());
}

export function applyAuditMigration(db: SealedSqlCipherDb): void {
  db.applyTrustedMigration(auditMigrationSql());
}

export function applyControlMigration(db: SealedSqlCipherDb): void {
  db.applyTrustedMigration(controlMigrationSql());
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
