-- Per-domain SQLCipher file: records + metric index + tombstones.
-- Soft-delete only: no physical DELETE of records rows in product logic.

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

-- Reject physical DELETE on records (tombstone path only).
CREATE TRIGGER IF NOT EXISTS records_no_delete
BEFORE DELETE ON records
BEGIN
  SELECT RAISE(ABORT, 'records are soft-deleted via tombstones only');
END;
