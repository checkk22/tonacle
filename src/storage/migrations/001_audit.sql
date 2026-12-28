-- Separate audit.db — append-only HMAC chain. Schema name matches harness: audit_entries.
-- Single source of truth: loaded by src/storage/migrate.ts

PRAGMA recursive_triggers=ON;

CREATE TABLE IF NOT EXISTS audit_entries (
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

CREATE TRIGGER IF NOT EXISTS audit_entries_no_update
BEFORE UPDATE ON audit_entries
BEGIN
  SELECT RAISE(ABORT, 'audit_entries is append-only');
END;

CREATE TRIGGER IF NOT EXISTS audit_entries_no_delete
BEFORE DELETE ON audit_entries
BEGIN
  SELECT RAISE(ABORT, 'audit_entries is append-only');
END;

-- Blocks INSERT OR REPLACE / REPLACE INTO / ON CONFLICT DO UPDATE (implicit DELETE).
CREATE TRIGGER IF NOT EXISTS audit_entries_no_replace
BEFORE INSERT ON audit_entries
WHEN EXISTS (SELECT 1 FROM audit_entries WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'audit_entries is append-only');
END;
