import { createHmac } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, describe, expect, it } from "vitest";
import { AUDIT_GENESIS, auditChainPayload } from "../../src/contracts/audit.js";
import { CONTROL_DB_FILE, SQLCIPHER } from "../../src/contracts/keys.js";
import {
  AUDIT_ANCHOR_MISMATCH,
  AUDIT_CHAIN_NOT_AUTHENTIC,
  auditChainNotAuthenticMessage,
  DATA_DIR_NOT_FOUND,
  shellSingleQuote,
} from "../../src/storage/schema-check.js";
import {
  deriveAuditChainHmacKey,
  deriveAuditKey,
  deriveControlKey,
  deriveDomainKey,
  openSqlCipher,
  sqlcipherKeyPragma,
} from "../../src/storage/sqlcipher.js";
import {
  AUDIT_JOURNAL_INTACT,
  AUDIT_RESET_ARCHIVE_ALTERED,
  AuditStateDesyncError,
  auditChainAuthentic,
  auditMatchesAnchor,
  MAX_ANCHOR_RECOVER,
  openAuditLog,
} from "../../src/vault/audit.js";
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

function breakAuditLink(vaultDir: string): void {
  const audit = path.join(vaultDir, "audit.db");
  withRaw(audit, deriveAuditKey(MASTER), (db) => {
    const triggers = db
      .prepare(
        `SELECT name, sql FROM sqlite_schema
         WHERE type = 'trigger' AND tbl_name = 'audit_entries' AND sql IS NOT NULL`,
      )
      .all() as Array<{ name: string; sql: string }>;
    for (const t of triggers) {
      db.exec(`DROP TRIGGER IF EXISTS "${t.name.replace(/"/g, '""')}"`);
    }
    db.prepare(`UPDATE audit_entries SET decision = 'allow' WHERE decision = 'deny'`).run();
    for (const t of triggers) {
      db.exec(t.sql);
    }
  });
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
    expect(() => openVault(vaultDir, MASTER)).toThrow(/incomplete vault/);
    expect(existsSync(audit)).toBe(false);
    expect(() => openVault(vaultDir, MASTER, { auditChainVerify: true })).toThrow(
      /incomplete vault/,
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

  it("refuses open when a middle link is flipped without recomputing HMACs", () => {
    const vaultDir = opened();
    const audit = path.join(vaultDir, "audit.db");
    withRaw(audit, deriveAuditKey(MASTER), (db) => {
      const triggers = db
        .prepare(
          `SELECT name, sql FROM sqlite_schema
           WHERE type = 'trigger' AND tbl_name = 'audit_entries' AND sql IS NOT NULL`,
        )
        .all() as Array<{ name: string; sql: string }>;
      for (const t of triggers) {
        db.exec(`DROP TRIGGER IF EXISTS "${t.name.replace(/"/g, '""')}"`);
      }
      db.prepare(`UPDATE audit_entries SET decision = 'allow' WHERE decision = 'deny'`).run();
      for (const t of triggers) {
        db.exec(t.sql);
      }
    });
    // Tip + count still match the anchor; authenticity must still refuse.
    const probe = openSqlCipher(audit, deriveAuditKey(MASTER), { readonly: true });
    expect(auditChainAuthentic(probe, deriveAuditChainHmacKey(MASTER))).toBe(false);
    probe.close();
    try {
      openVault(vaultDir, MASTER);
      expect.unreachable("should throw");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message.startsWith(AUDIT_CHAIN_NOT_AUTHENTIC)).toBe(true);
      expect(message).toContain("first broken index:");
      expect(message).toContain("Copy the data directory before any recovery action");
      expect(message.indexOf("Copy the data directory")).toBeLessThan(
        message.indexOf("cold backup"),
      );
      expect(message.indexOf("cold backup")).toBeLessThan(message.indexOf("reset-audit"));
      expect(message).toContain(
        `tonacle admin reset-audit --acknowledge-loss --data-dir ${shellSingleQuote(vaultDir)} --master-key-file <key>`,
      );
      expect(message).toContain("archives the broken audit journal");
      expect(message).toContain("domain data is preserved");
      expect(message).toBe(auditChainNotAuthenticMessage(vaultDir, 2));
    }
    const chain = openVault(vaultDir, MASTER, { auditChainVerify: true });
    expect(chain.audit.verify()).toEqual({ ok: false, reason: "chain_broken" });
    chain.close();
  });

  it("reset-audit recovers an inauthentic chain and preserves domain rows", async () => {
    const vaultDir = opened();
    const seeded = openVault(vaultDir, MASTER);
    const now = "2024-01-02T00:00:00.000Z";
    await seeded.store.insertRecord(seeded.store.handle("health"), {
      kind: "metric",
      id: "r-keep",
      sensitivity: "secret",
      source: "source-x",
      occurred_at: now,
      fields: { metric: "heart_rate", value: 72, ts: now },
    });
    seeded.close();

    const healthPath = path.join(vaultDir, "health.db");
    const beforeHealth = readFileSync(healthPath);
    const audit = path.join(vaultDir, "audit.db");
    withRaw(audit, deriveAuditKey(MASTER), (db) => {
      const triggers = db
        .prepare(
          `SELECT name, sql FROM sqlite_schema
           WHERE type = 'trigger' AND tbl_name = 'audit_entries' AND sql IS NOT NULL`,
        )
        .all() as Array<{ name: string; sql: string }>;
      for (const t of triggers) {
        db.exec(`DROP TRIGGER IF EXISTS "${t.name.replace(/"/g, '""')}"`);
      }
      db.prepare(`UPDATE audit_entries SET decision = 'allow' WHERE decision = 'deny'`).run();
      for (const t of triggers) {
        db.exec(t.sql);
      }
    });
    expect(() => openVault(vaultDir, MASTER)).toThrow(AUDIT_CHAIN_NOT_AUTHENTIC);

    const resetting = openVault(vaultDir, MASTER, { allowAuditReset: true });
    const result = resetting.resetAudit();
    expect(result.ok).toBe(true);
    expect(result.resets).toBe(1);
    expect(result.archived_as).toMatch(/^audit\.db\.broken-/);
    expect(result.archived_audit_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(path.join(vaultDir, result.archived_as!))).toBe(true);
    expect(statSync(path.join(vaultDir, result.archived_as!)).mode & 0o777).toBe(0o600);
    expect(existsSync(path.join(vaultDir, "audit.db"))).toBe(true);
    expect(readFileSync(healthPath).equals(beforeHealth)).toBe(true);
    expect(
      resetting.store.metricStats(
        resetting.store.handle("health"),
        "heart_rate",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ).count,
    ).toBe(1);
    const verified = resetting.audit.verify();
    expect(verified).toMatchObject({ ok: true, resets: 1 });
    if (!verified.ok) throw new Error("expected ok");
    const payload = JSON.parse(
      verified.entries[0]!.token_id.slice("audit_reset:".length),
    ) as {
      archived_audit_sha256: string;
      archived_as: string;
      reason: string;
      first_broken_index: number;
      expected_anchor_entry_count: number;
      expected_anchor_tip_hmac: string;
    };
    expect(payload.archived_audit_sha256).toBe(result.archived_audit_sha256);
    expect(payload.archived_as).toBe(result.archived_as);
    expect(payload.reason).toBe("chain_broken");
    expect(payload.first_broken_index).toBeGreaterThan(0);
    expect(payload.expected_anchor_entry_count).toBe(result.previous_entry_count);
    expect(payload.expected_anchor_tip_hmac).toBe(result.previous_tip_hmac);
    resetting.close();

    // Normal serve open works again after declared reset.
    const reopened = openVault(vaultDir, MASTER);
    expect(reopened.audit.verify()).toMatchObject({ ok: true, resets: 1 });
    expect(
      reopened.store.metricStats(
        reopened.store.handle("health"),
        "heart_rate",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ).count,
    ).toBe(1);
    reopened.close();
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

  it("refuses recovery when a middle entry was rewritten before a new tip", () => {
    const vaultDir = opened();
    // Grow to 4 entries with a matching anchor.
    {
      const vault = openVault(vaultDir, MASTER);
      vault.audit.appendNow({
        decision: "allow",
        token_id: "tok",
        ts: "2024-01-01T00:00:02.000Z",
      });
      vault.audit.appendNow({
        decision: "allow",
        token_id: "tok",
        ts: "2024-01-01T00:00:03.000Z",
      });
      vault.close();
    }
    const auditFile = path.join(vaultDir, "audit.db");
    const macKey = deriveAuditChainHmacKey(MASTER);
    const mac = (entry: {
      id: number;
      decision: "allow" | "deny";
      token_id: string;
      ts: string;
      prev_hmac: string;
    }) => createHmac("sha256", macKey).update(auditChainPayload(entry)).digest("hex");
    withRaw(auditFile, deriveAuditKey(MASTER), (db) => {
      const triggerSql = (
        [
          "audit_entries_no_update",
          "audit_entries_no_delete",
          "audit_entries_no_replace",
        ] as const
      ).map((name) => {
        const row = db
          .prepare(`SELECT sql FROM sqlite_schema WHERE name = ?`)
          .get(name) as { sql: string };
        db.exec(`DROP TRIGGER ${name}`);
        return row.sql;
      });
      const rows = db
        .prepare(
          `SELECT id, decision, token_id, ts, prev_hmac, hmac FROM audit_entries ORDER BY id`,
        )
        .all() as {
        id: number;
        decision: "allow" | "deny";
        token_id: string;
        ts: string;
        prev_hmac: string;
        hmac: string;
      }[];
      expect(rows).toHaveLength(4);
      let prev: string = AUDIT_GENESIS;
      for (const row of rows) {
        // Flip entry 2 so recomputed HMACs diverge from the anchored tip.
        const decision = row.id === 2 ? ("allow" as const) : row.decision;
        const entry = {
          id: row.id,
          decision,
          token_id: row.token_id,
          ts: row.ts,
          prev_hmac: prev,
        };
        const hmac = mac(entry);
        db.prepare(
          `UPDATE audit_entries SET decision = ?, prev_hmac = ?, hmac = ? WHERE id = ?`,
        ).run(decision, prev, hmac, row.id);
        prev = hmac;
      }
      db.prepare(`UPDATE audit_meta SET v = ? WHERE k = 'tip'`).run(prev);
      const entry5 = {
        id: 5,
        decision: "allow" as const,
        token_id: "tok",
        ts: "2024-01-01T00:00:04.000Z",
        prev_hmac: prev,
      };
      const hmac5 = mac(entry5);
      db.prepare(
        `INSERT INTO audit_entries (id, decision, token_id, ts, prev_hmac, hmac)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(5, "allow", "tok", entry5.ts, prev, hmac5);
      db.prepare(`UPDATE audit_meta SET v = ? WHERE k = 'tip'`).run(hmac5);
      for (const sql of triggerSql) db.exec(sql);
    });
    // Mutant without the anchored-prefix tip check would reopen and advance the
    // anchor to 5; the product must refuse instead.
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
    expect(chain.audit.verify()).toMatchObject({ ok: true, resets: 0 });
    chain.close();
  });

  it("mutant without prefix tip check would recover a rewritten chain", () => {
    // Demonstrates why the product always pins tip_hmac at entry_count.
    const weak = (
      count: number,
      tip: string,
      anchor: { entry_count: number; tip_hmac: string },
      authentic: boolean,
    ): "match" | "recover" | "broken" => {
      if (count === anchor.entry_count && tip === anchor.tip_hmac) return "match";
      if (authentic && count === anchor.entry_count + 1 && tip !== anchor.tip_hmac) {
        return "recover";
      }
      return "broken";
    };
    expect(
      weak(5, "new-tip", { entry_count: 4, tip_hmac: "old-tip" }, true),
    ).toBe("recover");
  });

  it("refuses to reseed an anchor after control.db is deleted", () => {
    const vaultDir = opened();
    unlinkSync(path.join(vaultDir, CONTROL_DB_FILE));
    expect(() => openVault(vaultDir, MASTER)).toThrow(/incomplete vault/);
    expect(() => openVault(vaultDir, MASTER)).toThrow(/missing:.*control\.db/);
    expect(() => openVault(vaultDir, MASTER, { auditChainVerify: true })).toThrow(
      /incomplete vault/,
    );
    expect(existsSync(path.join(vaultDir, CONTROL_DB_FILE))).toBe(false);
  });

  it("verify-audit never creates control or audit files", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-verify-empty-"));
    expect(() => openVault(dir, MASTER, { auditChainVerify: true })).toThrow(
      /no vault in/,
    );
    expect(existsSync(path.join(dir, CONTROL_DB_FILE))).toBe(false);
    expect(existsSync(path.join(dir, "audit.db"))).toBe(false);
  });

  it("verify-audit on a missing data-dir says data dir not found", () => {
    const missing = path.join(tmpdir(), `tonacle-missing-${Date.now()}`);
    expect(existsSync(missing)).toBe(false);
    try {
      openVault(missing, MASTER, { auditChainVerify: true });
      expect.unreachable("should throw");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toBe(DATA_DIR_NOT_FOUND);
      expect(message).not.toContain("Domain data is intact");
    }
  });

  it("accepts an authentic gap of 2 and refuses 3 or 33", () => {
    expect(MAX_ANCHOR_RECOVER).toBe(2);
    const vaultDir = opened();
    const auditFile = path.join(vaultDir, "audit.db");
    const macKey = deriveAuditChainHmacKey(MASTER);
    const appendOne = (ts: string) => {
      const audit = openSqlCipher(auditFile, deriveAuditKey(MASTER));
      audit.appendAuditEntry((head, tip) => {
        const prev = head?.hmac ?? AUDIT_GENESIS;
        if (tip !== prev) throw new Error("tip");
        const entry = {
          id: (head?.id ?? 0) + 1,
          decision: "allow" as const,
          token_id: "tok",
          ts,
          prev_hmac: prev,
        };
        return {
          ...entry,
          hmac: createHmac("sha256", macKey)
            .update(auditChainPayload(entry))
            .digest("hex"),
        };
      });
      const count = audit.auditLogState().count;
      audit.close();
      return count;
    };
    // Anchor at 2; gap of 2 → recover.
    expect(appendOne("2024-01-01T00:00:10.000Z")).toBe(3);
    expect(appendOne("2024-01-01T00:00:11.000Z")).toBe(4);
    {
      const auditProbe = openSqlCipher(auditFile, deriveAuditKey(MASTER), {
        readonly: true,
      });
      const controlProbe = openSqlCipher(
        path.join(vaultDir, CONTROL_DB_FILE),
        deriveControlKey(MASTER),
        { readonly: true },
      );
      const anchor = controlProbe.readAuditAnchor();
      expect(anchor?.entry_count).toBe(2);
      expect(
        auditMatchesAnchor(
          auditProbe,
          anchor,
          auditChainAuthentic(auditProbe, macKey),
        ),
      ).toBe("recover");
      auditProbe.close();
      controlProbe.close();
      const vault = openVault(vaultDir, MASTER);
      expect(vault.audit.verify()).toMatchObject({ ok: true });
      vault.close();
      const after = openSqlCipher(
        path.join(vaultDir, CONTROL_DB_FILE),
        deriveControlKey(MASTER),
        { readonly: true },
      );
      expect(after.readAuditAnchor()?.entry_count).toBe(4);
      after.close();
    }
    // Gap of 3 → refuse.
    expect(appendOne("2024-01-01T00:00:12.000Z")).toBe(5);
    expect(appendOne("2024-01-01T00:00:13.000Z")).toBe(6);
    expect(appendOne("2024-01-01T00:00:14.000Z")).toBe(7);
    expect(() => openVault(vaultDir, MASTER)).toThrow(AUDIT_ANCHOR_MISMATCH);
  });

  it("refuses a gap of 33 even from a GENESIS anchor", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-gap33-"));
    const empty = openVault(dir, MASTER);
    empty.close();
    const macKey = deriveAuditChainHmacKey(MASTER);
    const audit = openSqlCipher(path.join(dir, "audit.db"), deriveAuditKey(MASTER));
    for (let i = 0; i < 33; i++) {
      audit.appendAuditEntry((head, tip) => {
        const prev = head?.hmac ?? AUDIT_GENESIS;
        if (tip !== prev) throw new Error("tip");
        const entry = {
          id: (head?.id ?? 0) + 1,
          decision: "allow" as const,
          token_id: "tok",
          ts: `2024-02-01T00:00:${String(i).padStart(2, "0")}.000Z`,
          prev_hmac: prev,
        };
        return {
          ...entry,
          hmac: createHmac("sha256", macKey)
            .update(auditChainPayload(entry))
            .digest("hex"),
        };
      });
    }
    expect(audit.auditLogState().count).toBe(33);
    audit.close();
    const probe = openSqlCipher(path.join(dir, "audit.db"), deriveAuditKey(MASTER), {
      readonly: true,
    });
    const ctl = openSqlCipher(path.join(dir, CONTROL_DB_FILE), deriveControlKey(MASTER), {
      readonly: true,
    });
    expect(ctl.readAuditAnchor()?.entry_count).toBe(0);
    expect(
      auditMatchesAnchor(probe, ctl.readAuditAnchor(), auditChainAuthentic(probe, macKey)),
    ).toBe("broken");
    probe.close();
    ctl.close();
    expect(() => openVault(dir, MASTER)).toThrow(AUDIT_ANCHOR_MISMATCH);
  });

  it("fences further audited writes after an anchor write failure", () => {
    const vaultDir = opened();
    const auditDb = openSqlCipher(
      path.join(vaultDir, "audit.db"),
      deriveAuditKey(MASTER),
    );
    const controlDb = openSqlCipher(
      path.join(vaultDir, CONTROL_DB_FILE),
      deriveControlKey(MASTER),
    );
    let failAnchor = false;
    const wrapped = new Proxy(controlDb, {
      get(target, prop, receiver) {
        if (prop === "writeAuditAnchor") {
          return (entryCount: number, tipHmac: string) => {
            if (failAnchor) throw new Error("simulated anchor write failure");
            return target.writeAuditAnchor(entryCount, tipHmac);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const log = openAuditLog(
      auditDb,
      deriveAuditChainHmacKey(MASTER),
      wrapped,
      { seedTip: false },
    );
    failAnchor = true;
    expect(() =>
      log.appendNow({
        decision: "allow",
        token_id: "tok",
        ts: "2024-01-01T00:00:20.000Z",
      }),
    ).toThrow(/simulated anchor write failure/);
    expect(() =>
      log.appendNow({
        decision: "deny",
        token_id: "tok",
        ts: "2024-01-01T00:00:21.000Z",
      }),
    ).toThrow(/audit writes blocked after anchor failure/);
    auditDb.close();
    controlDb.close();
  });

  it("mismatch message names reset-audit without paths or secrets", () => {
    const vaultDir = opened();
    const audit = path.join(vaultDir, "audit.db");
    withRaw(audit, deriveAuditKey(MASTER), (db) => {
      const trigger = db
        .prepare(`SELECT sql FROM sqlite_schema WHERE name = 'audit_entries_no_delete'`)
        .get() as { sql: string };
      db.exec("DROP TRIGGER audit_entries_no_delete");
      db.prepare("DELETE FROM audit_entries WHERE id = 2").run();
      db.prepare(
        "UPDATE audit_meta SET v = (SELECT hmac FROM audit_entries WHERE id = 1) WHERE k = 'tip'",
      ).run();
      db.exec(trigger.sql);
    });
    try {
      openVault(vaultDir, MASTER);
      expect.unreachable("should throw");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toContain("audit log is missing or was rolled back");
      expect(message).toContain("Domain data is intact");
      expect(message).toContain("tonacle admin reset-audit --acknowledge-loss");
      expect(message).not.toContain(vaultDir);
      expect(message).not.toContain("unit-test-master");
      expect(message).not.toMatch(/\/home\/|\/tmp\/|\/var\//);
    }
  });

  it("reset-audit starts a new chain with a permanent audit_reset entry", () => {
    const vaultDir = opened();
    breakAuditLink(vaultDir);
    const vault = openVault(vaultDir, MASTER, { allowAuditReset: true });
    const result = vault.resetAudit();
    expect(result.ok).toBe(true);
    expect(result.previous_entry_count).toBe(2);
    expect(result.resets).toBe(1);
    expect(typeof result.archived_as).toBe("string");
    expect(typeof result.archived_audit_sha256).toBe("string");
    const verified = vault.audit.verify();
    expect(verified).toMatchObject({ ok: true, resets: 1 });
    if (!verified.ok) throw new Error("expected ok");
    expect(verified.entries).toHaveLength(1);
    expect(verified.entries[0]?.token_id.startsWith("audit_reset:")).toBe(true);
    const payload = JSON.parse(
      verified.entries[0]!.token_id.slice("audit_reset:".length),
    ) as {
      previous_entry_count: number;
      previous_tip_hmac: string;
      previous_audit_reset_hmac: string | null;
      reset_at: string;
      archived_audit_sha256: string | null;
      reason: string;
    };
    expect(payload.previous_entry_count).toBe(2);
    expect(payload.previous_tip_hmac).toBe(result.previous_tip_hmac);
    expect(payload.previous_audit_reset_hmac).toBeNull();
    expect(payload.archived_audit_sha256).toBe(result.archived_audit_sha256);
    expect(payload.reason).toBe("chain_broken");
    expect(JSON.stringify(payload)).not.toContain("previous_audit_reset_id");
    expect(payload.reset_at).toMatch(/^\d{4}-/);
    vault.close();

    const undeclared = opened();
    unlinkSync(path.join(undeclared, "audit.db"));
    expect(() => openVault(undeclared, MASTER)).toThrow(/incomplete vault/);
  });

  it("chains successive audit_reset entries by previous reset HMAC", () => {
    const vaultDir = opened();
    breakAuditLink(vaultDir);
    const first = openVault(vaultDir, MASTER, { allowAuditReset: true });
    const firstResult = first.resetAudit();
    const firstVerify = first.audit.verify();
    expect(firstVerify).toMatchObject({ ok: true, resets: 1 });
    if (!firstVerify.ok) throw new Error("expected ok");
    const firstPayload = JSON.parse(
      firstVerify.entries[0]!.token_id.slice("audit_reset:".length),
    ) as {
      previous_tip_hmac: string;
      previous_audit_reset_hmac: string | null;
    };
    expect(firstPayload.previous_audit_reset_hmac).toBeNull();
    expect(firstPayload.previous_tip_hmac).toBe(firstResult.previous_tip_hmac);
    let firstResetHmac = "";
    withRaw(path.join(vaultDir, "audit.db"), deriveAuditKey(MASTER), (db) => {
      const row = db
        .prepare(`SELECT hmac FROM audit_entries WHERE id = 1`)
        .get() as { hmac: string };
      firstResetHmac = row.hmac;
    });
    expect(firstResetHmac).toMatch(/^[0-9a-f]{64}$/);
    first.close();

    breakAuditLink(vaultDir);
    const second = openVault(vaultDir, MASTER, { allowAuditReset: true });
    const secondResult = second.resetAudit();
    expect(secondResult.resets).toBe(2);
    const secondVerify = second.audit.verify();
    expect(secondVerify).toMatchObject({ ok: true, resets: 2 });
    if (!secondVerify.ok) throw new Error("expected ok");
    expect(secondVerify.entries).toHaveLength(1);
    const secondPayload = JSON.parse(
      secondVerify.entries[0]!.token_id.slice("audit_reset:".length),
    ) as {
      previous_tip_hmac: string;
      previous_audit_reset_hmac: string | null;
    };
    expect(secondPayload.previous_audit_reset_hmac).toBe(firstResetHmac);
    expect(secondPayload.previous_tip_hmac).toBe(secondResult.previous_tip_hmac);
    expect(secondPayload.previous_tip_hmac).not.toBe(firstPayload.previous_tip_hmac);
    second.close();

    const auditFile = path.join(vaultDir, "audit.db");
    withRaw(auditFile, deriveAuditKey(MASTER), (db) => {
      const trigger = db
        .prepare(`SELECT sql FROM sqlite_schema WHERE name = 'audit_entries_no_update'`)
        .get() as { sql: string };
      db.exec("DROP TRIGGER audit_entries_no_update");
      const row = db
        .prepare(`SELECT token_id FROM audit_entries WHERE id = 1`)
        .get() as { token_id: string };
      const tampered = row.token_id.replace(firstResetHmac, "0".repeat(64));
      db.prepare(`UPDATE audit_entries SET token_id = ? WHERE id = 1`).run(tampered);
      db.exec(trigger.sql);
    });
    const chain = openVault(vaultDir, MASTER, { auditChainVerify: true });
    expect(chain.audit.verify()).toEqual({ ok: false, reason: "chain_broken" });
    chain.close();
  });

  it("reset-audit refuses an intact journal without writing", () => {
    const vaultDir = opened();
    const before = readFileSync(path.join(vaultDir, "audit.db"));
    const vault = openVault(vaultDir, MASTER, { allowAuditReset: true });
    expect(() => vault.resetAudit()).toThrow(AUDIT_JOURNAL_INTACT);
    vault.close();
    expect(readFileSync(path.join(vaultDir, "audit.db")).equals(before)).toBe(true);
  });

  it("reset-audit accepts a missing audit.db with reason missing", () => {
    const vaultDir = opened();
    const openedVault = openVault(vaultDir, MASTER);
    openedVault.close();
    unlinkSync(path.join(vaultDir, "audit.db"));
    for (const suffix of ["-wal", "-shm"] as const) {
      const side = path.join(vaultDir, `audit.db${suffix}`);
      if (existsSync(side)) unlinkSync(side);
    }
    const resetting = openVault(vaultDir, MASTER, { allowAuditReset: true });
    const result = resetting.resetAudit();
    expect(result.ok).toBe(true);
    expect(result.archived_as).toBeNull();
    expect(result.archived_audit_sha256).toBeNull();
    const verified = resetting.audit.verify();
    expect(verified).toMatchObject({ ok: true, resets: 1 });
    if (!verified.ok) throw new Error("expected ok");
    const payload = JSON.parse(
      verified.entries[0]!.token_id.slice("audit_reset:".length),
    ) as {
      reason: string;
      archived_as: string | null;
      expected_anchor_entry_count: number;
      expected_anchor_tip_hmac: string;
    };
    expect(payload.reason).toBe("missing");
    expect(payload.archived_as).toBeNull();
    expect(payload.expected_anchor_entry_count).toBe(result.previous_entry_count);
    expect(payload.expected_anchor_tip_hmac).toBe(result.previous_tip_hmac);
    resetting.close();
  });

  it("shell-quotes dataDir with an apostrophe in the refuse message", () => {
    const src = opened();
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-quote-"));
    const vaultDir = path.join(dir, "dir'with-quote");
    cpSync(src, vaultDir, { recursive: true });
    rmSync(src, { recursive: true, force: true });
    breakAuditLink(vaultDir);
    try {
      openVault(vaultDir, MASTER);
      expect.unreachable("should throw");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toContain(shellSingleQuote(vaultDir));
      expect(message.startsWith(AUDIT_CHAIN_NOT_AUTHENTIC)).toBe(true);
      expect(message).toContain(`'\\''`);
    }
  });

  it("serve-time journal unlink/rename/truncate become AuditStateDesyncError", () => {
    const cases = ["unlink", "rename-over", "truncate-zero"] as const;
    for (const op of cases) {
      const vaultDir = opened();
      const vault = openVault(vaultDir, MASTER);
      const auditPath = path.join(vaultDir, "audit.db");
      if (op === "unlink") unlinkSync(auditPath);
      else if (op === "truncate-zero") truncateSync(auditPath, 0);
      else {
        renameSync(auditPath, `${auditPath}.bak`);
        writeFileSync(auditPath, Buffer.alloc(64, 0x41), { mode: 0o600 });
      }
      expect(() =>
        vault.audit.appendNow({
          decision: "allow",
          token_id: "tok",
          ts: new Date().toISOString(),
        }),
      ).toThrow(AuditStateDesyncError);
      vault.close();
    }
  });

  it("open refuses a vault DB that is a symlink", () => {
    const vaultDir = opened();
    const health = path.join(vaultDir, "health.db");
    const real = `${health}.real`;
    renameSync(health, real);
    symlinkSync(real, health);
    expect(lstatSync(health).isSymbolicLink()).toBe(true);
    expect(() => openVault(vaultDir, MASTER)).toThrow(/incomplete vault/);
  });

  it("open and verify refuse a tampered audit_reset archive", () => {
    const vaultDir = opened();
    breakAuditLink(vaultDir);
    const resetting = openVault(vaultDir, MASTER, { allowAuditReset: true });
    const result = resetting.resetAudit();
    expect(result.archived_as).toBeTruthy();
    resetting.close();
    const archive = path.join(vaultDir, result.archived_as!);
    const bytes = Buffer.from(readFileSync(archive));
    bytes[0] = bytes[0]! ^ 0xff;
    writeFileSync(archive, bytes);
    expect(() => openVault(vaultDir, MASTER)).toThrow(AUDIT_RESET_ARCHIVE_ALTERED);
    expect(() => openVault(vaultDir, MASTER, { auditChainVerify: true })).toThrow(
      AUDIT_RESET_ARCHIVE_ALTERED,
    );
  });

  it("reopens a cold coherent full-folder restore", () => {
    const vaultDir = opened();
    const backup = mkdtempSync(path.join(tmpdir(), "tonacle-backup-"));
    cpSync(vaultDir, backup, { recursive: true });
    const live = openVault(vaultDir, MASTER);
    live.audit.appendNow({
      decision: "allow",
      token_id: "tok",
      ts: "2024-01-01T00:00:09.000Z",
    });
    live.close();
    // Restore the cold pair (control.db + audit.db from the same snapshot).
    for (const name of [CONTROL_DB_FILE, "audit.db", "health.db", "finance.db", "home.db", "docs.db"]) {
      copyFileSync(path.join(backup, name), path.join(vaultDir, name));
    }
    const restored = openVault(vaultDir, MASTER);
    expect(restored.audit.verify()).toMatchObject({ ok: true, resets: 0 });
    restored.close();
    rmSync(backup, { recursive: true, force: true });
  });

  it("verify-audit opens control and domains read-only without chmod", () => {
    const vaultDir = opened();
    const files = [
      CONTROL_DB_FILE,
      "audit.db",
      "health.db",
      "finance.db",
      "home.db",
      "docs.db",
    ];
    for (const name of files) {
      chmodSync(path.join(vaultDir, name), 0o644);
    }
    const before = Object.fromEntries(
      files.map((name) => {
        const file = path.join(vaultDir, name);
        return [name, { bytes: readFileSync(file), mode: statSync(file).mode & 0o777 }];
      }),
    );
    const chain = openVault(vaultDir, MASTER, { auditChainVerify: true });
    expect(chain.audit.verify()).toMatchObject({ ok: true, resets: 0 });
    chain.close();
    for (const name of files) {
      const file = path.join(vaultDir, name);
      expect(statSync(file).mode & 0o777).toBe(0o644);
      expect(readFileSync(file).equals(before[name]!.bytes)).toBe(true);
    }
  });
});

describe("interrupted domain initialization", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("refuses an empty-schema domain file on an otherwise complete vault (no silent recreate)", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-init-"));
    // An interrupted domain init can leave an encrypted file with an empty
    // user schema. On an existing vault that must not be silently rebuilt.
    const vault = openVault(dir, MASTER);
    vault.close();
    const file = path.join(dir, "health.db");
    const key = deriveDomainKey(MASTER, "health");
    rmSync(file, { force: true });
    const db = new Database(file);
    db.pragma(`cipher='${SQLCIPHER.cipher}'`);
    db.pragma(sqlcipherKeyPragma(key));
    db.exec("BEGIN IMMEDIATE");
    db.exec(`CREATE TABLE records (id TEXT PRIMARY KEY NOT NULL)`);
    db.close();

    const probe = openSqlCipher(file, key, { readonly: true });
    expect(probe.schemaObjects().filter((o) => !o.name.startsWith("sqlite_"))).toEqual([]);
    probe.close();

    expect(() => openVault(dir, MASTER)).toThrow(/incomplete vault/);
    expect(() => openVault(dir, MASTER)).toThrow(/health\.db/);
  });
});
