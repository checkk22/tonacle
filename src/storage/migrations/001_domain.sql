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

-- Per-kind floor (populated when the domain DB is opened). INSERT below floor is rejected.
CREATE TABLE IF NOT EXISTS sensitivity_floor (
  kind TEXT PRIMARY KEY NOT NULL,
  floor TEXT NOT NULL CHECK (floor IN ('public', 'internal', 'secret', 'top_secret'))
);

CREATE TRIGGER IF NOT EXISTS records_reject_below_floor
BEFORE INSERT ON records
WHEN EXISTS (
  SELECT 1 FROM sensitivity_floor sf
  WHERE sf.kind = NEW.kind
    AND CASE NEW.sensitivity
      WHEN 'public' THEN 0
      WHEN 'internal' THEN 1
      WHEN 'secret' THEN 2
      WHEN 'top_secret' THEN 3
      ELSE -1
    END
    <
    CASE sf.floor
      WHEN 'public' THEN 0
      WHEN 'internal' THEN 1
      WHEN 'secret' THEN 2
      WHEN 'top_secret' THEN 3
      ELSE -1
    END
)
BEGIN
  SELECT RAISE(ABORT, 'sensitivity below domain floor');
END;
