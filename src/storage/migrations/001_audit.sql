-- Separate audit.db — append-only HMAC chain. No cleartext business payloads.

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
