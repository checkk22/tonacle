-- SQLite-level sensitivity floor for one domain file. Fails closed: a record
-- whose kind has no floor row, or whose sensitivity is unknown, is rejected.

CREATE TABLE IF NOT EXISTS sensitivity_floor (
  kind TEXT PRIMARY KEY NOT NULL,
  floor TEXT NOT NULL CHECK (floor IN ('public', 'internal', 'secret', 'top_secret'))
);

CREATE VIEW IF NOT EXISTS sensitivity_rank (level, rank) AS
VALUES ('public', 0), ('internal', 1), ('secret', 2), ('top_secret', 3);

CREATE TRIGGER IF NOT EXISTS records_floor_insert
BEFORE INSERT ON records
WHEN NOT EXISTS (
  SELECT 1 FROM sensitivity_floor f
  JOIN sensitivity_rank lo ON lo.level = f.floor
  JOIN sensitivity_rank cur ON cur.level = NEW.sensitivity
  WHERE f.kind = NEW.kind AND cur.rank >= lo.rank
)
BEGIN
  SELECT RAISE(ABORT, 'sensitivity below domain floor');
END;

CREATE TRIGGER IF NOT EXISTS records_floor_update
BEFORE UPDATE ON records
WHEN NOT EXISTS (
  SELECT 1 FROM sensitivity_floor f
  JOIN sensitivity_rank lo ON lo.level = f.floor
  JOIN sensitivity_rank cur ON cur.level = NEW.sensitivity
  WHERE f.kind = NEW.kind AND cur.rank >= lo.rank
)
BEGIN
  SELECT RAISE(ABORT, 'sensitivity below domain floor');
END;

CREATE TRIGGER IF NOT EXISTS sensitivity_floor_no_update
BEFORE UPDATE ON sensitivity_floor
BEGIN
  SELECT RAISE(ABORT, 'sensitivity floor is immutable');
END;

CREATE TRIGGER IF NOT EXISTS sensitivity_floor_no_delete
BEFORE DELETE ON sensitivity_floor
BEGIN
  SELECT RAISE(ABORT, 'sensitivity floor is immutable');
END;
