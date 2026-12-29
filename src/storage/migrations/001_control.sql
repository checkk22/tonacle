-- control.db — hashed capability tokens only (never raw secrets).
-- Single source of truth: loaded by src/storage/migrate.ts

PRAGMA recursive_triggers=ON;

CREATE TABLE IF NOT EXISTS tokens (
  token_id TEXT PRIMARY KEY NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('mcp', 'ingest')),
  policy_json TEXT,
  domain TEXT,
  source TEXT,
  allowed_kinds_json TEXT,
  expires_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS tokens_hash_idx ON tokens(token_hash);
