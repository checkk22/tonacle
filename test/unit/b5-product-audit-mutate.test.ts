import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dropAuditTriggers, mutateAuditViaFile } from "../../harness/lib/audit.js";
import { openSqlCipher as openHarnessSqlCipher } from "../../harness/lib/sqlcipher.js";
import { applyAuditMigration } from "../../src/storage/migrate.js";
import {
  deriveAuditKey,
  openSqlCipher,
} from "../../src/storage/sqlcipher.js";

const MASTER = "test-master-passphrase-NOT-FOR-PRODUCTION";

describe("B5 mutateAuditViaFile on product audit schema", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function seedProductAudit(): {
    dataDir: string;
    masterKeyFile: string;
    file: string;
  } {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-b5-prod-"));
    const dataDir = path.join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const masterKeyFile = path.join(dir, "master.key");
    writeFileSync(masterKeyFile, `${MASTER}\n`, { mode: 0o600 });

    const file = path.join(dataDir, "audit.db");
    const db = openSqlCipher(file, deriveAuditKey(MASTER));
    applyAuditMigration(db);
    const ts = new Date().toISOString();
    for (const row of [
      { id: 1, decision: "allow" as const, token_id: "t1", hmac: "h1", prev: "GENESIS" },
      { id: 2, decision: "deny" as const, token_id: "t2", hmac: "h2", prev: "h1" },
      { id: 3, decision: "allow" as const, token_id: "t3", hmac: "h3", prev: "h2" },
    ]) {
      db.insertAuditEntry({
        id: row.id,
        decision: row.decision,
        token_id: row.token_id,
        ts,
        prev_hmac: row.prev,
        hmac: row.hmac,
      });
    }
    expect(() => db.tryUpdateAuditDecision(2, "allow")).toThrow(/append-only|ABORT/i);
    db.close();
    return { dataDir, masterKeyFile, file };
  }

  it("all four B5 mutations apply on migrate.ts product schema", () => {
    const ops = [
      "flip-decision",
      "delete-middle",
      "truncate-tail",
      "rewrite-sha256-no-hmac",
    ] as const;

    for (const op of ops) {
      const { dataDir, masterKeyFile, file } = seedProductAudit();
      expect(() => mutateAuditViaFile({ dataDir, masterKeyFile }, op)).not.toThrow();
      const check = openSqlCipher(file, deriveAuditKey(MASTER));
      const rows = check.selectAuditEntries();
      if (op === "flip-decision") {
        expect(rows.find((r) => r.id === 2)?.decision).toBe("allow");
      } else if (op === "delete-middle") {
        expect(rows.find((r) => r.id === 2)).toBeUndefined();
        expect(rows).toHaveLength(2);
      } else if (op === "truncate-tail") {
        expect(rows.find((r) => r.id === 3)).toBeUndefined();
        expect(rows).toHaveLength(2);
      } else if (op === "rewrite-sha256-no-hmac") {
        expect(rows).toHaveLength(3);
        expect(rows[0]?.hmac).toMatch(/^[a-f0-9]{64}$/);
      }
      check.close();
      rmSync(dir, { recursive: true, force: true });
      dir = "";
    }
  });

  it("dropAuditTriggers lists sqlite_master then allows UPDATE", () => {
    const { file } = seedProductAudit();
    const raw = openHarnessSqlCipher(file, deriveAuditKey(MASTER));
    const dropped = dropAuditTriggers(raw);
    expect(dropped.length).toBeGreaterThan(0);
    raw.prepare("UPDATE audit_entries SET decision = 'allow' WHERE id = 2").run();
    const row = raw
      .prepare("SELECT decision FROM audit_entries WHERE id = 2")
      .get() as { decision: string };
    expect(row.decision).toBe("allow");
    raw.close();
  });
});
