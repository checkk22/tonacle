import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, describe, expect, it } from "vitest";
import { SQLCIPHER } from "../../src/contracts/keys.js";
import { VAULT_SCHEMA_MISMATCH } from "../../src/storage/schema-check.js";
import {
  deriveDomainKey,
  sqlcipherKeyPragma,
} from "../../src/storage/sqlcipher.js";
import { openVault } from "../../src/vault/vault.js";

const MASTER = Buffer.from("unit-test-master");

function rewriteFrozenWeeksWithRowid(file: string, key: Buffer): void {
  const db = new Database(file);
  db.pragma(`cipher='${SQLCIPHER.cipher}'`);
  db.pragma(sqlcipherKeyPragma(key));
  db.pragma("recursive_triggers=OFF");
  db.exec(`
    DROP TRIGGER IF EXISTS frozen_weeks_no_update;
    DROP TRIGGER IF EXISTS frozen_weeks_no_delete;
    DROP TRIGGER IF EXISTS frozen_weeks_no_replace;
    DROP TABLE frozen_weeks;
    CREATE TABLE frozen_weeks (
      metric TEXT NOT NULL,
      week TEXT NOT NULL,
      max_sensitivity TEXT NOT NULL,
      min_bucket_size INTEGER NOT NULL,
      not_before TEXT NOT NULL,
      count INTEGER NOT NULL,
      avg REAL NOT NULL,
      frozen_at TEXT NOT NULL,
      PRIMARY KEY (metric, week, max_sensitivity, min_bucket_size, not_before)
    );
    CREATE TRIGGER frozen_weeks_no_update
    BEFORE UPDATE ON frozen_weeks
    BEGIN
      SELECT RAISE(ABORT, 'frozen_weeks are immutable');
    END;
    CREATE TRIGGER frozen_weeks_no_delete
    BEFORE DELETE ON frozen_weeks
    BEGIN
      SELECT RAISE(ABORT, 'frozen_weeks are immutable');
    END;
    CREATE TRIGGER frozen_weeks_no_replace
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
  `);
  db.close();
}

describe("vault open refuses a mismatched on-disk schema", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("opens a freshly created data directory", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-schema-fresh-"));
    const vault = openVault(dir, MASTER);
    vault.close();
  });

  it("refuses a folder whose frozen_weeks table still has a rowid", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-schema-old-"));
    const vault = openVault(dir, MASTER);
    vault.close();
    rewriteFrozenWeeksWithRowid(
      path.join(dir, "health.db"),
      deriveDomainKey(MASTER, "health"),
    );
    expect(() => openVault(dir, MASTER)).toThrow(VAULT_SCHEMA_MISMATCH);
  });
});
