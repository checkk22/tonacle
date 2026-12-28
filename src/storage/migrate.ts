import type { SqlDb } from "./sqlcipher.js";

/** Mirrors src/storage/migrations/001_domain.sql */
export const DOMAIN_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS records (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  sensitivity TEXT NOT NULL,
  source TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  tombstoned_at TEXT
);

CREATE TABLE IF NOT EXISTS metric_points (
  record_id TEXT NOT NULL REFERENCES records(id),
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  ts TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS metric_points_agg_idx
  ON metric_points(record_id, metric, value, ts);

CREATE TABLE IF NOT EXISTS tombstones (
  record_id TEXT PRIMARY KEY NOT NULL REFERENCES records(id),
  tombstoned_at TEXT NOT NULL,
  reason TEXT
);

CREATE TRIGGER IF NOT EXISTS records_no_delete
BEFORE DELETE ON records
BEGIN
  SELECT RAISE(ABORT, 'records are soft-deleted via tombstones only');
END;
`.trim();

/** Mirrors src/storage/migrations/001_audit.sql */
export const AUDIT_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('allow', 'deny')),
  token_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  prev_hmac TEXT NOT NULL,
  hmac TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_meta (
  k TEXT PRIMARY KEY NOT NULL,
  v TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS audit_log_no_update
BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER IF NOT EXISTS audit_log_no_delete
BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
`.trim();

export function domainMigrationSql(): string {
  return DOMAIN_MIGRATION_SQL;
}

export function auditMigrationSql(): string {
  return AUDIT_MIGRATION_SQL;
}

export function applyDomainMigration(db: SqlDb): void {
  db.exec(DOMAIN_MIGRATION_SQL);
}

export function applyAuditMigration(db: SqlDb): void {
  db.exec(AUDIT_MIGRATION_SQL);
}
