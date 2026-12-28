import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyAuditMigration,
  AUDIT_ENTRIES_COLUMNS,
} from "../../src/storage/migrate.js";
import {
  deriveAuditKey,
  openSqlCipher,
  type AuditEntryRow,
} from "../../src/storage/sqlcipher.js";

const MASTER = "test-master-passphrase-NOT-FOR-PRODUCTION";

describe("audit_entries append-only (REPLACE / UPDATE / DELETE attacks)", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function openAudit() {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-audit-atk-"));
    const file = path.join(dir, "audit.db");
    const db = openSqlCipher(file, deriveAuditKey(MASTER));
    applyAuditMigration(db);
    const original: AuditEntryRow = {
      id: 1,
      decision: "deny",
      token_id: "tokA",
      ts: new Date().toISOString(),
      prev_hmac: "GENESIS",
      hmac: "hmac1",
    };
    db.insertAuditEntry(original);
    return { db, original };
  }

  it("schema matches harness audit_entries columns", () => {
    const { db } = openAudit();
    const cols = db.tableInfo("audit_entries").map((c) => c.name);
    expect(cols).toEqual([...AUDIT_ENTRIES_COLUMNS]);
    db.close();
  });

  it("INSERT OR REPLACE cannot forge deny→allow", () => {
    const { db, original } = openAudit();
    expect(() =>
      db.tryInsertOrReplaceAudit({
        ...original,
        decision: "allow",
        token_id: "forged",
        hmac: "forged",
      }),
    ).toThrow(/append-only|ABORT/i);
    const rows = db.selectAuditEntries();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.decision).toBe("deny");
    expect(rows[0]?.token_id).toBe("tokA");
    db.close();
  });

  it("REPLACE INTO cannot forge deny→allow", () => {
    const { db, original } = openAudit();
    expect(() =>
      db.tryReplaceIntoAudit({
        ...original,
        decision: "allow",
        token_id: "forged",
      }),
    ).toThrow(/append-only|ABORT/i);
    expect(db.selectAuditEntries()[0]?.decision).toBe("deny");
    db.close();
  });

  it("INSERT … ON CONFLICT DO UPDATE cannot forge", () => {
    const { db, original } = openAudit();
    expect(() =>
      db.tryUpsertAuditOnConflict({
        ...original,
        decision: "allow",
        token_id: "forged",
      }),
    ).toThrow(/append-only|ABORT/i);
    expect(db.selectAuditEntries()[0]?.decision).toBe("deny");
    db.close();
  });

  it("UPDATE is rejected", () => {
    const { db } = openAudit();
    expect(() => db.tryUpdateAuditDecision(1, "allow")).toThrow(
      /append-only|ABORT/i,
    );
    db.close();
  });

  it("DELETE is rejected", () => {
    const { db } = openAudit();
    expect(() => db.tryDeleteAudit(1)).toThrow(/append-only|ABORT/i);
    expect(db.selectAuditEntries()).toHaveLength(1);
    db.close();
  });
});
