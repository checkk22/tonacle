import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyAuditMigration,
  applyDomainMigration,
  AUDIT_ENTRIES_COLUMNS,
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
    const now = new Date().toISOString();
    db.insertRecord({
      id: "r1",
      kind: "metric",
      sensitivity: "secret",
      source: "source-x",
      occurred_at: now,
      payload_json: "{}",
      created_at: now,
      tombstoned_at: null,
    });
    db.insertMetricPoint({
      record_id: "r1",
      metric: "heart_rate",
      value: 72,
      ts: now,
    });
    expect(db.getMetricValue("r1")).toBe(72);
    expect(() => db.tryDeleteRecord("r1")).toThrow(
      /tombstones|soft-deleted|ABORT/i,
    );
    db.close();

    const bytes = readFileSync(file);
    expect(bytes.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)).toBe(
      false,
    );
  });

  it("audit migration: UPDATE/DELETE rejected; no SQLite header; harness columns", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-mig-audit-"));
    const file = path.join(dir, "audit.db");
    const key = deriveAuditKey(MASTER);
    const db = openSqlCipher(file, key);
    applyAuditMigration(db);
    expect(db.tableInfo("audit_entries").map((c) => c.name)).toEqual([
      ...AUDIT_ENTRIES_COLUMNS,
    ]);
    db.insertAuditEntry({
      id: 1,
      decision: "allow",
      token_id: "tok",
      ts: new Date().toISOString(),
      prev_hmac: "GENESIS",
      hmac: "hmac1",
    });
    expect(() => db.tryUpdateAuditDecision(1, "deny")).toThrow(
      /append-only|ABORT/i,
    );
    expect(() => db.tryDeleteAudit(1)).toThrow(/append-only|ABORT/i);
    db.close();

    const bytes = readFileSync(file);
    expect(bytes.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)).toBe(
      false,
    );
  });
});
