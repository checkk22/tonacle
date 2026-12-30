import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { verifyAudit } from "./cli.js";
import {
  auditChainPayload,
  type AuditEntryView,
  type AuditVerifyFail,
  type AuditVerifyOk,
} from "./contract.js";
import { deriveAuditChainHmacKey, deriveAuditKey } from "./crypto-probe.js";
import { dbPath } from "./disk.js";
import { runWithCleanup, runWithCleanupSync } from "./lifecycle.js";
import { tryParseJson } from "./outcome.js";
import { openSqlCipher, type SqlDb } from "./sqlcipher.js";

export type AuditVerifyParsed = AuditVerifyOk | AuditVerifyFail;

export function parseAuditVerifyOutput(stdout: string): AuditVerifyParsed {
  const decoded = tryParseJson(stdout.trim());
  if (!decoded.ok) {
    throw new Error(`verify-audit did not return JSON: ${stdout}`);
  }
  const parsed: unknown = decoded.value;
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`verify-audit JSON not an object: ${stdout}`);
  }
  const o = parsed as Record<string, unknown>;
  if (o["ok"] === true) {
    if (!Array.isArray(o["entries"])) {
      throw new Error(`verify-audit ok=true missing entries[]: ${stdout}`);
    }
    return { ok: true, entries: o["entries"] as AuditEntryView[] };
  }
  if (o["ok"] === false) {
    if (o["reason"] !== "chain_broken") {
      throw new Error(`verify-audit ok=false must use reason=chain_broken: ${stdout}`);
    }
    return { ok: false, reason: "chain_broken" };
  }
  throw new Error(`verify-audit missing ok boolean: ${stdout}`);
}

export async function expectAuditChainValid(opts: {
  dataDir: string;
  masterKeyFile: string;
}): Promise<AuditVerifyOk> {
  const result = await verifyAudit(opts);
  if (result.code !== 0) {
    throw new Error(`verify-audit failed: ${result.stderr || result.stdout}`);
  }
  const parsed = parseAuditVerifyOutput(result.stdout);
  if (!parsed.ok) {
    throw new Error(`verify-audit reported ok=false: ${result.stdout}`);
  }
  return parsed;
}

export async function expectAuditChainInvalid(opts: {
  dataDir: string;
  masterKeyFile: string;
}): Promise<AuditVerifyFail> {
  const result = await verifyAudit(opts);
  if (result.code === 0) {
    throw new Error("verify-audit exited 0 after tampering — expected non-zero");
  }
  const parsed = parseAuditVerifyOutput(result.stdout);
  if (parsed.ok) {
    throw new Error("verify-audit unexpectedly ok=true after tampering");
  }
  if (parsed.reason !== "chain_broken") {
    throw new Error(`expected reason=chain_broken, got ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

type AuditRow = {
  id: number;
  decision: string;
  token_id: string;
  ts: string;
  prev_hmac: string;
  hmac: string;
};

/**
 * Attacker with the audit SQLCipher key + file access can DROP triggers then
 * mutate. List trigger names from sqlite_master (no hard-coded names).
 */
export function dropAuditTriggers(db: SqlDb): string[] {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'trigger'
         AND (tbl_name = 'audit_entries' OR sql LIKE '%audit_entries%')`,
    )
    .all() as Array<{ name: string }>;
  const names = rows.map((r) => r.name).filter(Boolean);
  for (const name of names) {
    db.exec(`DROP TRIGGER IF EXISTS "${name.replace(/"/g, '""')}"`);
  }
  return names;
}

/**
 * Test-only: open audit.db with HKDF audit key and mutate logical rows.
 * Not a product admin command. Drops product append-only triggers first
 * (simulates key-holder file attacker) so B5 still exercises chain verify.
 */
export function mutateAuditViaFile(
  opts: { dataDir: string; masterKeyFile: string },
  op:
    | "flip-decision"
    | "delete-middle"
    | "truncate-tail"
    | "rewrite-sha256-no-hmac"
    | "advance-tip",
): void {
  const master = readFileSync(opts.masterKeyFile, "utf8").trim();
  const key = deriveAuditKey(master);
  const file = dbPath(opts.dataDir, "audit");
  const db = openSqlCipher(file, key);
  runWithCleanupSync(() => {
    // Snapshot trigger SQL before drop so flip-decision can restore them.
    // Leaving triggers dropped makes serve fail on schema mismatch and hides
    // the authentic-chain open check (tip/count still match after a flip).
    const triggerSql = (
      db
        .prepare(
          `SELECT sql FROM sqlite_master
           WHERE type = 'trigger'
             AND (tbl_name = 'audit_entries' OR IFNULL(sql,'') LIKE '%audit_entries%')
             AND sql IS NOT NULL`,
        )
        .all() as Array<{ sql: string }>
    ).map((r) => r.sql);
    dropAuditTriggers(db);

    const rows = db
      .prepare(
        "SELECT id, decision, token_id, ts, prev_hmac, hmac FROM audit_entries ORDER BY id ASC",
      )
      .all() as AuditRow[];
    if (rows.length === 0) throw new Error("audit empty — cannot mutate");

    if (op === "flip-decision") {
      const deny = rows.find((e) => e.decision === "deny");
      if (!deny) throw new Error("no deny row to flip");
      db.prepare("UPDATE audit_entries SET decision = 'allow' WHERE id = ?").run(deny.id);
      for (const sql of triggerSql) {
        db.exec(sql);
      }
      return;
    }
    if (op === "delete-middle") {
      const idx = rows.length >= 3 ? 1 : Math.floor(rows.length / 2);
      const victim = rows[idx];
      if (!victim) throw new Error("no middle row");
      db.prepare("DELETE FROM audit_entries WHERE id = ?").run(victim.id);
      return;
    }
    if (op === "truncate-tail") {
      const last = rows[rows.length - 1];
      if (!last) throw new Error("no row to truncate");
      db.prepare("DELETE FROM audit_entries WHERE id = ?").run(last.id);
      // Leave tip pointing at removed hmac.
      db.prepare("INSERT OR REPLACE INTO audit_meta(k, v) VALUES ('tip', ?)").run(last.hmac);
      return;
    }
    if (op === "advance-tip") {
      // Append one authentic entry so tip/count move past the live process expectation.
      const last = rows[rows.length - 1];
      if (!last) throw new Error("no row to advance");
      const macKey = deriveAuditChainHmacKey(master);
      const entry = {
        id: last.id + 1,
        decision: "allow" as const,
        token_id: "external-tamper",
        ts: new Date().toISOString(),
        prev_hmac: last.hmac,
      };
      const hmac = createHmac("sha256", macKey)
        .update(auditChainPayload(entry))
        .digest("hex");
      db.prepare(
        `INSERT INTO audit_entries(id, decision, token_id, ts, prev_hmac, hmac)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(entry.id, entry.decision, entry.token_id, entry.ts, entry.prev_hmac, hmac);
      db.prepare("INSERT OR REPLACE INTO audit_meta(k, v) VALUES ('tip', ?)").run(hmac);
      for (const sql of triggerSql) {
        db.exec(sql);
      }
      return;
    }
    if (op === "rewrite-sha256-no-hmac") {
      db.exec("DELETE FROM audit_entries");
      const ins = db.prepare(
        "INSERT INTO audit_entries(id, decision, token_id, ts, prev_hmac, hmac) VALUES (?, ?, ?, ?, ?, ?)",
      );
      let prev = "GENESIS";
      let tip = "GENESIS";
      for (const row of rows) {
        const payload = `${row.id}|${row.decision}|${row.token_id}|${row.ts}|${prev}`;
        const hmac = createHash("sha256").update(payload, "utf8").digest("hex");
        ins.run(row.id, row.decision, row.token_id, row.ts, prev, hmac);
        prev = hmac;
        tip = hmac;
      }
      db.prepare("INSERT OR REPLACE INTO audit_meta(k, v) VALUES ('tip', ?)").run(tip);
    }
  }, () => {
    db.close();
  });
}

function withAuditDb(
  opts: { dataDir: string; masterKeyFile: string },
  body: (db: SqlDb) => void,
): void {
  const master = readFileSync(opts.masterKeyFile, "utf8").trim();
  const key = deriveAuditKey(master);
  const file = dbPath(opts.dataDir, "audit");
  const db = openSqlCipher(file, key);
  runWithCleanupSync(
    () => {
      body(db);
    },
    () => {
      db.close();
    },
  );
}

/** Install BEFORE INSERT RAISE(ABORT) on audit_entries (key-holder, while serve runs). */
export function installAuditInsertAbort(opts: {
  dataDir: string;
  masterKeyFile: string;
}): void {
  withAuditDb(opts, (db) => {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS audit_entries_harness_abort
      BEFORE INSERT ON audit_entries
      BEGIN
        SELECT RAISE(ABORT, 'audit blocked');
      END;
    `);
  });
}

export function dropAuditInsertAbort(opts: {
  dataDir: string;
  masterKeyFile: string;
}): void {
  withAuditDb(opts, (db) => {
    db.exec("DROP TRIGGER IF EXISTS audit_entries_harness_abort");
  });
}

export function countDecisions(
  entries: AuditEntryView[],
  decision: "allow" | "deny",
): number {
  return entries.filter((e) => e.decision === decision).length;
}

export function countTokenId(entries: AuditEntryView[], tokenId: string): number {
  return entries.filter((e) => e.token_id === tokenId).length;
}

/** List `audit.db.broken-*` archives in a data directory (main file only). */
export function listBrokenAuditArchives(dataDir: string): string[] {
  if (!existsSync(dataDir)) return [];
  return readdirSync(dataDir)
    .filter((name) => name.startsWith("audit.db.broken-") && !name.endsWith("-wal") && !name.endsWith("-shm"))
    .map((name) => path.join(dataDir, name))
    .sort();
}

export function assertBrokenAuditArchive(opts: {
  dataDir: string;
  expectedSha256: string;
}): string {
  const archives = listBrokenAuditArchives(opts.dataDir);
  if (archives.length === 0) {
    throw new Error("broken audit archive missing");
  }
  if (archives.length !== 1) {
    throw new Error(`expected one broken audit archive, got ${archives.length}`);
  }
  const archive = archives[0];
  if (archive === undefined) throw new Error("broken audit archive missing");
  const mode = statSync(archive).mode & 0o777;
  if (mode !== 0o600) {
    throw new Error(`broken audit archive mode ${mode.toString(8)} !== 0600`);
  }
  const sha = createHash("sha256").update(readFileSync(archive)).digest("hex");
  if (sha !== opts.expectedSha256) {
    throw new Error(
      `archived_audit_sha256 mismatch: file=${sha} entry=${opts.expectedSha256}`,
    );
  }
  return archive;
}

/**
 * Run verify-audit against an archived audit.db by copying the vault into a
 * temp data-dir and replacing audit.db with the archive. Expects chain_broken.
 */
export async function expectArchivedAuditChainInvalid(opts: {
  dataDir: string;
  masterKeyFile: string;
  archiveFile: string;
}): Promise<AuditVerifyFail> {
  const root = mkdtempSync(path.join(tmpdir(), "tonacle-archive-verify-"));
  const tempData = path.join(root, "data");
  let result: AuditVerifyFail | undefined;
  await runWithCleanup(async () => {
    cpSync(opts.dataDir, tempData, { recursive: true });
    for (const name of readdirSync(tempData)) {
      if (name === "audit.db" || name.startsWith("audit.db")) {
        rmSync(path.join(tempData, name), { force: true });
      }
    }
    writeFileSync(path.join(tempData, "audit.db"), readFileSync(opts.archiveFile), {
      mode: 0o600,
    });
    chmodSync(path.join(tempData, "audit.db"), 0o600);
    result = await expectAuditChainInvalid({
      dataDir: tempData,
      masterKeyFile: opts.masterKeyFile,
    });
  }, () => {
    rmSync(root, { recursive: true, force: true });
  });
  if (result === undefined) throw new Error("archived audit verify produced no result");
  return result;
}

export function parseAuditResetPayload(tokenId: string): Record<string, unknown> {
  if (!tokenId.startsWith("audit_reset:")) {
    throw new Error(`expected audit_reset token_id, got ${tokenId}`);
  }
  const parsed: unknown = JSON.parse(tokenId.slice("audit_reset:".length));
  if (parsed === null || typeof parsed !== "object") {
    throw new Error("audit_reset payload is not an object");
  }
  return parsed as Record<string, unknown>;
}

/** Scenario-safe checks for the B11 audit_reset archive fields. */
export function assertAuditResetArchiveFields(payload: Record<string, unknown>): string {
  const sha = payload["archived_audit_sha256"];
  if (typeof sha !== "string") {
    throw new Error("archived_audit_sha256 recorded");
  }
  if (payload["reason"] !== "chain_broken") {
    throw new Error("reset reason");
  }
  if (typeof payload["first_broken_index"] !== "number") {
    throw new Error("first_broken_index recorded");
  }
  return sha;
}

/** Live-serve journal file attacks (R2): unlink / rename-over / truncate-0. */
export function breakAuditJournalFile(
  dataDir: string,
  op: "unlink" | "rename-over" | "truncate-zero",
): void {
  const file = dbPath(dataDir, "audit");
  if (op === "unlink") {
    unlinkSync(file);
    return;
  }
  if (op === "truncate-zero") {
    truncateSync(file, 0);
    return;
  }
  renameSync(file, `${file}.bak`);
  writeFileSync(file, Buffer.alloc(64, 0x41), { mode: 0o600 });
}

/** Replace a vault DB with a symlink to a copy (R4). */
export function replaceVaultDbWithSymlink(
  dataDir: string,
  name: "health" | "audit",
): void {
  const file = dbPath(dataDir, name);
  const target = `${file}.real`;
  renameSync(file, target);
  symlinkSync(target, file);
}

/** Corrupt the bytes of a broken-audit archive cited by audit_reset (R3). */
export function tamperBrokenAuditArchive(dataDir: string): void {
  const names = readdirSync(dataDir).filter((n) => n.startsWith("audit.db.broken-"));
  if (names.length === 0) throw new Error("no broken audit archive to tamper");
  const name = names[0];
  if (name === undefined) throw new Error("no broken audit archive to tamper");
  const file = path.join(dataDir, name);
  const bytes = Buffer.from(readFileSync(file));
  bytes[0] = bytes[0]! ^ 0xff;
  writeFileSync(file, bytes);
}

/** Scenario-safe checks for reset-audit reason: missing (R5). */
export function assertAuditResetMissingFields(payload: Record<string, unknown>): void {
  if (payload["reason"] !== "missing") {
    throw new Error("reason missing");
  }
  if (payload["archived_as"] !== null) {
    throw new Error("archived_as null");
  }
  if (payload["archived_audit_sha256"] !== null) {
    throw new Error("sha null");
  }
  if (typeof payload["expected_anchor_entry_count"] !== "number") {
    throw new Error("expected_anchor_entry_count recorded");
  }
  if (typeof payload["expected_anchor_tip_hmac"] !== "string") {
    throw new Error("expected_anchor_tip_hmac recorded");
  }
}
