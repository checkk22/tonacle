import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyAuditMigration,
  applyDomainMigration,
} from "../../src/storage/migrate.js";
import {
  deriveAuditKey,
  deriveDomainKey,
  openSqlCipher,
} from "../../src/storage/sqlcipher.js";

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "utf8");
const MASTER = "test-master-passphrase-NOT-FOR-PRODUCTION";

describe("SQLCipher migrations", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("domain migration: encrypted file, schema, no plaintext header", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-mig-domain-"));
    const file = path.join(dir, "health.db");
    const key = deriveDomainKey(MASTER, "health");
    const db = openSqlCipher(file, key);
    applyDomainMigration(db);
    db.prepare(
      `INSERT INTO records (id, kind, sensitivity, source, occurred_at, payload_json, created_at)
       VALUES (?, 'metric', 'secret', 'source-x', ?, '{}', ?)`,
    ).run("r1", new Date().toISOString(), new Date().toISOString());
    db.prepare(
      `INSERT INTO metric_points (record_id, metric, value, ts) VALUES (?, ?, ?, ?)`,
    ).run("r1", "heart_rate", 72, new Date().toISOString());
    const row = db
      .prepare(`SELECT value FROM metric_points WHERE record_id = ?`)
      .get("r1") as { value: number };
    expect(row.value).toBe(72);
    expect(() => db.exec(`DELETE FROM records WHERE id = 'r1'`)).toThrow(
      /tombstones|soft-deleted|ABORT/i,
    );
    db.close();

    const bytes = readFileSync(file);
    expect(bytes.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)).toBe(
      false,
    );
  });

  it("audit migration: UPDATE/DELETE rejected; no SQLite header", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-mig-audit-"));
    const file = path.join(dir, "audit.db");
    const key = deriveAuditKey(MASTER);
    const db = openSqlCipher(file, key);
    applyAuditMigration(db);
    db.prepare(
      `INSERT INTO audit_log (id, decision, token_id, ts, prev_hmac, hmac)
       VALUES (1, 'allow', 'tok', ?, 'GENESIS', 'hmac1')`,
    ).run(new Date().toISOString());

    expect(() =>
      db.exec(`UPDATE audit_log SET decision = 'deny' WHERE id = 1`),
    ).toThrow(/append-only|ABORT/i);
    expect(() => db.exec(`DELETE FROM audit_log WHERE id = 1`)).toThrow(
      /append-only|ABORT/i,
    );
    db.close();

    const bytes = readFileSync(file);
    expect(bytes.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)).toBe(
      false,
    );
  });

  it("ATTACH is denied by statement guard", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-mig-attach-"));
    const a = path.join(dir, "a.db");
    const b = path.join(dir, "b.db");
    const key = deriveDomainKey(MASTER, "health");
    const dbA = openSqlCipher(a, key);
    applyDomainMigration(dbA);
    const dbB = openSqlCipher(b, key);
    applyDomainMigration(dbB);
    dbB.close();
    expect(() =>
      dbA.exec(`ATTACH DATABASE '${b.replace(/'/g, "''")}' AS other`),
    ).toThrow(/ATTACH is disabled/i);
    dbA.close();
  });
});

