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
