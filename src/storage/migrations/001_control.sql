-- control.db: capability tokens, stored only as SHA-256 hashes.

CREATE TABLE IF NOT EXISTS tokens (
  token_id TEXT PRIMARY KEY NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('mcp', 'ingest')),
  grant_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
);

CREATE TRIGGER IF NOT EXISTS tokens_no_unrevoke
BEFORE UPDATE OF revoked ON tokens
WHEN OLD.revoked = 1 AND NEW.revoked = 0
BEGIN
  SELECT RAISE(ABORT, 'revocation is final');
END;

-- Witness of the audit chain tip. Lives in control.db so deleting or rolling
-- back audit.db is detectable. The audit row is committed first; this row
-- follows. A crash can leave the witness one entry behind a verified chain.
CREATE TABLE IF NOT EXISTS audit_anchor (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  entry_count INTEGER NOT NULL CHECK (entry_count >= 0),
  tip_hmac TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS audit_anchor_no_delete
BEFORE DELETE ON audit_anchor
BEGIN
  SELECT RAISE(ABORT, 'audit anchor is immutable');
END;

CREATE TRIGGER IF NOT EXISTS audit_anchor_monotonic
BEFORE UPDATE ON audit_anchor
WHEN NEW.entry_count != OLD.entry_count + 1 OR NEW.id != OLD.id
BEGIN
  SELECT RAISE(ABORT, 'audit anchor must advance by one entry');
END;
