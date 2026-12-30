import { createHmac } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, describe, expect, it } from "vitest";
import { AUDIT_GENESIS, auditChainPayload } from "../../src/contracts/audit.js";
import { SQLCIPHER } from "../../src/contracts/keys.js";
import { AUDIT_ANCHOR_MISMATCH } from "../../src/storage/schema-check.js";
import {
  deriveAuditChainHmacKey,
  deriveAuditKey,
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

describe("audit chain anchor in control.db", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function opened(): string {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-anchor-"));
    const vault = openVault(dir, MASTER);
    vault.audit.appendNow({
      decision: "allow",
      token_id: "tok",
      ts: "2024-01-01T00:00:00.000Z",
    });
    vault.audit.appendNow({
      decision: "deny",
      token_id: "tok",
      ts: "2024-01-01T00:00:01.000Z",
    });
    vault.close();
    return dir;
  }

  it("refuses a deleted audit.db and does not recreate it", () => {
    const vaultDir = opened();
    const audit = path.join(vaultDir, "audit.db");
    unlinkSync(audit);
    expect(() => openVault(vaultDir, MASTER)).toThrow(AUDIT_ANCHOR_MISMATCH);
    expect(existsSync(audit)).toBe(false);
    expect(() => openVault(vaultDir, MASTER, { auditChainVerify: true })).toThrow(
      AUDIT_ANCHOR_MISMATCH,
    );
    expect(existsSync(audit)).toBe(false);
  });

  it("refuses a truncated audit log", () => {
    const vaultDir = opened();
    const audit = path.join(vaultDir, "audit.db");
    withRaw(audit, deriveAuditKey(MASTER), (db) => {
      const trigger = db
        .prepare(`SELECT sql FROM sqlite_schema WHERE name = 'audit_entries_no_delete'`)
        .get() as { sql: string };
      db.exec("DROP TRIGGER audit_entries_no_delete");
      db.prepare("DELETE FROM audit_entries WHERE id = 2").run();
      db.prepare("UPDATE audit_meta SET v = (SELECT hmac FROM audit_entries WHERE id = 1) WHERE k = 'tip'").run();
      db.exec(trigger.sql);
    });
    expect(() => openVault(vaultDir, MASTER)).toThrow(AUDIT_ANCHOR_MISMATCH);
    const chain = openVault(vaultDir, MASTER, { auditChainVerify: true });
    expect(chain.audit.verify()).toEqual({ ok: false, reason: "chain_broken" });
    chain.close();
  });

  it("refuses an audit.db rolled back to an older copy", () => {
    const vaultDir = opened();
    const audit = path.join(vaultDir, "audit.db");
    const older = path.join(vaultDir, "audit.older");
    copyFileSync(audit, older);
    const vault = openVault(vaultDir, MASTER);
    vault.audit.appendNow({
      decision: "allow",
      token_id: "tok",
      ts: "2024-01-01T00:00:02.000Z",
    });
    vault.close();
    copyFileSync(older, audit);
    expect(() => openVault(vaultDir, MASTER)).toThrow(AUDIT_ANCHOR_MISMATCH);
    const chain = openVault(vaultDir, MASTER, { auditChainVerify: true });
    expect(chain.audit.verify()).toEqual({ ok: false, reason: "chain_broken" });
    chain.close();
  });

  it("repairs a crash between the audit commit and the anchor update", () => {
    const vaultDir = opened();
    const auditFile = path.join(vaultDir, "audit.db");
    const audit = openSqlCipher(auditFile, deriveAuditKey(MASTER));
    const macKey = deriveAuditChainHmacKey(MASTER);
    audit.appendAuditEntry((head, tip) => {
      const prev = head?.hmac ?? AUDIT_GENESIS;
      if (tip !== prev) throw new Error("tip");
      const entry = {
        id: (head?.id ?? 0) + 1,
        decision: "allow" as const,
        token_id: "tok",
        ts: "2024-01-01T00:00:03.000Z",
        prev_hmac: prev,
      };
      const hmac = createHmac("sha256", macKey)
        .update(auditChainPayload(entry))
        .digest("hex");
      return { ...entry, hmac };
    });
    expect(audit.auditLogState().count).toBe(3);
    audit.close();

    const vault = openVault(vaultDir, MASTER);
    expect(vault.audit.verify().ok).toBe(true);
    vault.close();

    const chain = openVault(vaultDir, MASTER, { auditChainVerify: true });
    expect(chain.audit.verify().ok).toBe(true);
    chain.close();
  });
});

describe("interrupted domain initialization", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("rolls back a stop between schema and floor, then reopens cleanly", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-init-"));
    const file = path.join(dir, "health.db");
    const key = deriveDomainKey(MASTER, "health");
    const db = new Database(file);
    db.pragma(`cipher='${SQLCIPHER.cipher}'`);
    db.pragma(sqlcipherKeyPragma(key));
    db.exec("BEGIN IMMEDIATE");
    db.exec(`CREATE TABLE records (id TEXT PRIMARY KEY NOT NULL)`);
    db.close();

    const probe = openSqlCipher(file, key, { readonly: true });
    expect(probe.schemaObjects().filter((o) => !o.name.startsWith("sqlite_"))).toEqual([]);
    probe.close();

    const vault = openVault(dir, MASTER);
    vault.close();
    const again = openVault(dir, MASTER);
    again.close();
  });
});
