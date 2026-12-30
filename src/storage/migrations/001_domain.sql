-- Per-domain SQLCipher file: records + metric index + tombstones.
-- Soft-delete only: no physical DELETE of records rows in product logic.
-- Single source of truth: loaded by src/storage/migrate.ts

PRAGMA recursive_triggers=ON;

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

-- Closed-vocabulary state samples. `value` is a declared name, never free text.
CREATE TABLE IF NOT EXISTS state_points (
  record_id TEXT NOT NULL REFERENCES records(id),
  state TEXT NOT NULL,
  value TEXT NOT NULL,
  ts TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS state_points_agg_idx
  ON state_points(record_id, state, value, ts);

CREATE TABLE IF NOT EXISTS state_series (
  name TEXT PRIMARY KEY NOT NULL
);

-- Occupied metric keys: first writer of (source, metric, occurred_at) wins.
-- Shared by /ingest, MQTT, CSV, and Apple Health.
CREATE TABLE IF NOT EXISTS import_keys (
  source TEXT NOT NULL,
  metric TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  record_id TEXT NOT NULL REFERENCES records(id),
  UNIQUE (source, metric, occurred_at)
);

-- Apple Health derived daily totals (steps / sleep_minutes / active_energy).
-- Only these rows may be replaced by a later export; raw CSV/MQTT/ingest points
-- never appear here. export_at is the ExportDate instant that produced the total.
CREATE TABLE IF NOT EXISTS derived_daily_points (
  record_id TEXT PRIMARY KEY NOT NULL REFERENCES records(id),
  source TEXT NOT NULL,
  metric TEXT NOT NULL,
  local_day TEXT NOT NULL,
  export_at TEXT NOT NULL,
  UNIQUE (source, metric, local_day)
);

CREATE TRIGGER IF NOT EXISTS derived_daily_points_no_delete
BEFORE DELETE ON derived_daily_points
BEGIN
  SELECT RAISE(ABORT, 'derived_daily_points delete forbidden');
END;

-- Blocks INSERT OR REPLACE / REPLACE INTO / ON CONFLICT DO UPDATE (implicit DELETE).
CREATE TRIGGER IF NOT EXISTS derived_daily_points_no_replace
BEFORE INSERT ON derived_daily_points
WHEN EXISTS (SELECT 1 FROM derived_daily_points WHERE record_id = NEW.record_id)
BEGIN
  SELECT RAISE(ABORT, 'derived_daily_points replace forbidden');
END;

CREATE TABLE IF NOT EXISTS tombstones (
  record_id TEXT PRIMARY KEY NOT NULL REFERENCES records(id),
  tombstoned_at TEXT NOT NULL,
  reason TEXT
);

-- Immutable week snapshots: once a closed week is published under a policy key,
-- late points for that week are never included in later publishes of the same key.
CREATE TABLE IF NOT EXISTS frozen_weeks (
  metric TEXT NOT NULL,
  week TEXT NOT NULL,
  max_sensitivity TEXT NOT NULL,
  min_bucket_size INTEGER NOT NULL,
  not_before TEXT NOT NULL,
  count INTEGER NOT NULL,
  avg REAL NOT NULL,
  frozen_at TEXT NOT NULL,
  PRIMARY KEY (metric, week, max_sensitivity, min_bucket_size, not_before)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS frozen_weeks_no_update
BEFORE UPDATE ON frozen_weeks
BEGIN
  SELECT RAISE(ABORT, 'frozen_weeks are immutable');
END;

CREATE TRIGGER IF NOT EXISTS frozen_weeks_no_delete
BEFORE DELETE ON frozen_weeks
BEGIN
  SELECT RAISE(ABORT, 'frozen_weeks are immutable');
END;

-- Blocks INSERT OR REPLACE / REPLACE INTO / ON CONFLICT DO UPDATE (implicit DELETE).
CREATE TRIGGER IF NOT EXISTS frozen_weeks_no_replace
BEFORE INSERT ON frozen_weeks
WHEN EXISTS (
  SELECT 1 FROM frozen_weeks
  WHERE metric = NEW.metric
    AND week = NEW.week
    AND max_sensitivity = NEW.max_sensitivity
    AND min_bucket_size = NEW.min_bucket_size
    AND not_before = NEW.not_before
)
BEGIN
  SELECT RAISE(ABORT, 'frozen_weeks are immutable');
END;

-- Immutable closed-week state histograms. `counts_json` is a closed map value→count.
CREATE TABLE IF NOT EXISTS frozen_state_weeks (
  state TEXT NOT NULL,
  week TEXT NOT NULL,
  max_sensitivity TEXT NOT NULL,
  min_bucket_size INTEGER NOT NULL,
  not_before TEXT NOT NULL,
  counts_json TEXT NOT NULL,
  frozen_at TEXT NOT NULL,
  PRIMARY KEY (state, week, max_sensitivity, min_bucket_size, not_before)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS frozen_state_weeks_no_update
BEFORE UPDATE ON frozen_state_weeks
BEGIN
  SELECT RAISE(ABORT, 'frozen_state_weeks are immutable');
END;

CREATE TRIGGER IF NOT EXISTS frozen_state_weeks_no_delete
BEFORE DELETE ON frozen_state_weeks
BEGIN
  SELECT RAISE(ABORT, 'frozen_state_weeks are immutable');
END;

CREATE TRIGGER IF NOT EXISTS frozen_state_weeks_no_replace
BEFORE INSERT ON frozen_state_weeks
WHEN EXISTS (
  SELECT 1 FROM frozen_state_weeks
  WHERE state = NEW.state
    AND week = NEW.week
    AND max_sensitivity = NEW.max_sensitivity
    AND min_bucket_size = NEW.min_bucket_size
    AND not_before = NEW.not_before
)
BEGIN
  SELECT RAISE(ABORT, 'frozen_state_weeks are immutable');
END;

CREATE TRIGGER IF NOT EXISTS records_no_delete
BEFORE DELETE ON records
BEGIN
  SELECT RAISE(ABORT, 'records are soft-deleted via tombstones only');
END;

-- Reject INSERT OR REPLACE / ON CONFLICT DO UPDATE that would delete+reinsert.
CREATE TRIGGER IF NOT EXISTS records_no_replace
BEFORE INSERT ON records
WHEN EXISTS (SELECT 1 FROM records WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'records replace forbidden; use tombstones');
END;

-- Sensitivity floor: never lower an existing row's sensitivity rank.
CREATE TRIGGER IF NOT EXISTS records_no_sensitivity_downgrade
BEFORE UPDATE OF sensitivity ON records
WHEN
  CASE NEW.sensitivity
    WHEN 'public' THEN 0
    WHEN 'internal' THEN 1
    WHEN 'secret' THEN 2
    WHEN 'top_secret' THEN 3
    ELSE -1
  END
  <
  CASE OLD.sensitivity
    WHEN 'public' THEN 0
    WHEN 'internal' THEN 1
    WHEN 'secret' THEN 2
    WHEN 'top_secret' THEN 3
    ELSE -1
  END
BEGIN
  SELECT RAISE(ABORT, 'sensitivity cannot be lowered');
END;
