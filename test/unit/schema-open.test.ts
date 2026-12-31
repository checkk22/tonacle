import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, describe, expect, it } from "vitest";
import { CONTROL_DB_FILE, SQLCIPHER } from "../../src/contracts/keys.js";
import { VAULT_SCHEMA_MISMATCH } from "../../src/storage/schema-check.js";
import {
  deriveAuditKey,
  deriveControlKey,
  deriveDomainKey,
  openSqlCipher,
  sqlcipherKeyPragma,
} from "../../src/storage/sqlcipher.js";
import { openVault } from "../../src/vault/vault.js";

const MASTER = Buffer.from("unit-test-master");

function withRaw(file: string, key: Buffer, fn: (db: Database.Database) => void): void {
  const db = new Database(file);
  db.pragma(`cipher='${SQLCIPHER.cipher}'`);
  db.pragma(sqlcipherKeyPragma(key));
  try {
    fn(db);
  } finally {
    db.close();
  }
}

function snapshot(file: string): { bytes: Buffer; mode: number } {
  return { bytes: readFileSync(file), mode: statSync(file).mode & 0o777 };
}

function rewriteFrozenWeeksWithRowid(file: string, key: Buffer): void {
  withRaw(file, key, (db) => {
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
  });
}

describe("vault open refuses a mismatched on-disk schema", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function freshVault(): string {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-schema-"));
    const vault = openVault(dir, MASTER);
    vault.close();
    return dir;
  }

  it("opens a freshly created data directory", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-schema-fresh-"));
    const vault = openVault(dir, MASTER);
    vault.close();
  });

  it("refuses a folder whose frozen_weeks table still has a rowid", () => {
    const vaultDir = freshVault();
    rewriteFrozenWeeksWithRowid(
      path.join(vaultDir, "health.db"),
      deriveDomainKey(MASTER, "health"),
    );
    expect(() => openVault(vaultDir, MASTER)).toThrow(VAULT_SCHEMA_MISMATCH);
  });

  it("sees sqliteXhidden and sqliteX_hidden instead of treating them as internal", () => {
    const vaultDir = freshVault();
    const file = path.join(vaultDir, "health.db");
    const key = deriveDomainKey(MASTER, "health");
    for (const name of ["sqliteXhidden", "sqliteX_hidden"]) {
      withRaw(file, key, (db) => {
        db.exec(`
          CREATE TRIGGER ${name} AFTER INSERT ON metric_points
          BEGIN
            UPDATE metric_points SET value = 999 WHERE record_id = NEW.record_id;
          END;
        `);
      });
      const probe = openSqlCipher(file, key, { readonly: true });
      expect(probe.schemaObjects().some((o) => o.name === name)).toBe(true);
      probe.close();
      expect(() => openVault(vaultDir, MASTER)).toThrow(/erases all data/);
      expect(() => openVault(vaultDir, MASTER)).toThrow(/tonacle admin import-csv/);
      expect(() => openVault(vaultDir, MASTER)).toThrow(/README\.md/);
      withRaw(file, key, (db) => {
        db.exec(`DROP TRIGGER ${name}`);
      });
    }
  });

  it("verify-audit refuses an added audit view and does not chmod the file", () => {
    const vaultDir = freshVault();
    const file = path.join(vaultDir, "audit.db");
    withRaw(file, deriveAuditKey(MASTER), (db) => {
      db.exec("CREATE VIEW audit_extra AS SELECT id FROM audit_entries");
    });
    chmodSync(file, 0o644);
    const before = snapshot(file);
    expect(() => openVault(vaultDir, MASTER, { auditChainVerify: true })).toThrow(
      VAULT_SCHEMA_MISMATCH,
    );
    const after = snapshot(file);
    expect(after.bytes.equals(before.bytes)).toBe(true);
    expect(after.mode).toBe(0o644);
  });

  it("refuses a missing protection trigger and leaves the file byte-identical", () => {
    const cases = [
      {
        file: "health.db",
        key: deriveDomainKey(MASTER, "health"),
        trigger: "frozen_weeks_no_replace",
      },
      {
        file: "audit.db",
        key: deriveAuditKey(MASTER),
        trigger: "audit_entries_no_replace",
      },
      {
        file: CONTROL_DB_FILE,
        key: deriveControlKey(MASTER),
        trigger: "tokens_no_unrevoke",
      },
      {
        file: CONTROL_DB_FILE,
        key: deriveControlKey(MASTER),
        trigger: "tokens_issued_at_immutable",
      },
    ];
    for (const item of cases) {
      const vaultDir = freshVault();
      const file = path.join(vaultDir, item.file);
      withRaw(file, item.key, (db) => {
        db.exec(`DROP TRIGGER ${item.trigger}`);
      });
      chmodSync(file, 0o644);
      const before = snapshot(file);
      expect(() => openVault(vaultDir, MASTER)).toThrow(VAULT_SCHEMA_MISMATCH);
      const after = snapshot(file);
      expect(after.bytes.equals(before.bytes)).toBe(true);
      expect(after.mode).toBe(before.mode);
      expect(after.mode).toBe(0o644);
      withRaw(file, item.key, (db) => {
        const row = db
          .prepare(`SELECT name FROM sqlite_schema WHERE name = ?`)
          .get(item.trigger);
        expect(row).toBeUndefined();
      });
      if (item.trigger === "audit_entries_no_replace") {
        chmodSync(file, 0o644);
        const beforeVerify = snapshot(file);
        const chain = openVault(vaultDir, MASTER, { auditChainVerify: true });
        expect(chain.audit.verify().ok).toBe(true);
        chain.close();
        const afterVerify = snapshot(file);
        expect(afterVerify.bytes.equals(beforeVerify.bytes)).toBe(true);
        expect(afterVerify.mode).toBe(0o644);
        withRaw(file, item.key, (db) => {
          const row = db
            .prepare(`SELECT name FROM sqlite_schema WHERE name = ?`)
            .get(item.trigger);
          expect(row).toBeUndefined();
        });
      }
      rmSync(vaultDir, { recursive: true, force: true });
      dir = "";
    }
  });
});
