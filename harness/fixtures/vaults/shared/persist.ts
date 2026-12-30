import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3-multiple-ciphers";
import {
  CLOSED_DOMAINS,
  DATA_FILES,
  type Domain,
} from "../../../lib/contract.js";
import { deriveAuditKey, deriveDomainKey } from "./crypto.js";
import { openSqlCipher, type SqlDb } from "./sqlcipher.js";
import type {
  AuditRow,
  AuditStore,
  DomainStore,
  FrozenWeekRow,
  MetaStore,
  StoredEvent,
  TokenRecord,
  VaultMutations,
} from "./types.js";

export type { AuditStore };

export type VaultPaths = {
  dataDir: string;
  master: string;
  mutations: VaultMutations;
  /** In-process audit tip/count expectation for runtime desync detection. */
  runtimeAuditExpect?: { count: number; tip: string };
  /** Inode identity of audit.db at serve open (rename-over / unlink detection). */
  runtimeAuditJournal?: { dev: number; ino: number };
  /** Set when MCP hit AuditStateDesyncError (may be swallowed by the SDK). */
  pendingAuditDesync?: boolean;
};

/** Product migration SQL — single source under src/storage/migrations/. */
function productMigrationSql(name: "001_domain.sql" | "001_audit.sql"): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return readFileSync(
    path.resolve(here, "../../../../src/storage/migrations", name),
    "utf8",
  );
}

function domainKey(vp: VaultPaths, domain: string): Buffer {
  if (vp.mutations.sharedDomainKey) {
    // All domains share the health key — cross-open with health key wrongly succeeds.
    return deriveDomainKey(vp.master, "health");
  }
  return deriveDomainKey(vp.master, domain);
}

function domainFile(vp: VaultPaths, domain: string): string {
  if (domain === "meta") return path.join(vp.dataDir, "meta.db");
  return path.join(vp.dataDir, DATA_FILES[domain as Domain]);
}

function openPlain(file: string): SqlDb {
  return new Database(file);
}

function openDomainDb(vp: VaultPaths, domain: string): SqlDb {
  const file = domainFile(vp, domain);
  if (vp.mutations.plaintextDb) {
    const db = openPlain(file);
    ensureDomainSchema(db);
    return db;
  }
  const db = openSqlCipher(file, domainKey(vp, domain));
  ensureDomainSchema(db);
  return db;
}

function openAuditDb(vp: VaultPaths): SqlDb {
  const file = path.join(vp.dataDir, DATA_FILES.audit);
  if (vp.mutations.plaintextDb) {
    const db = openPlain(file);
    ensureAuditSchema(db);
    return db;
  }
  const db = openSqlCipher(file, deriveAuditKey(vp.master));
  ensureAuditSchema(db);
  return db;
}

function ensureDomainSchema(db: SqlDb): void {
  // Product schema (records / metric_points / tombstones / frozen_weeks + triggers).
  db.exec(productMigrationSql("001_domain.sql"));
  // Fixture JSON event store (test double convenience; coexists with product tables).
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      json TEXT NOT NULL
    );
  `);
}

function ensureAuditSchema(db: SqlDb): void {
  // Product audit_entries + append-only triggers (recursive_triggers=ON).
  db.exec(productMigrationSql("001_audit.sql"));
}

function ensureMetaSchema(db: SqlDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tokens (
      token_id TEXT PRIMARY KEY,
      json TEXT NOT NULL
    );
  `);
}

/** Drop audit_entries triggers listed in sqlite_master (key-holder attacker). */
function dropAuditTriggers(db: SqlDb): void {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'trigger'
         AND (tbl_name = 'audit_entries' OR IFNULL(sql,'') LIKE '%audit_entries%')`,
    )
    .all() as Array<{ name: string }>;
  for (const row of rows) {
    if (!row.name) continue;
    db.exec(`DROP TRIGGER IF EXISTS "${row.name.replace(/"/g, '""')}"`);
  }
}

export function ensureLayout(vp: VaultPaths): void {
  mkdirSync(vp.dataDir, { recursive: true });

  if (vp.mutations.plaintextDb) {
    for (const domain of CLOSED_DOMAINS) {
      writeFileSync(domainFile(vp, domain), "");
      const db = openPlain(domainFile(vp, domain));
      ensureDomainSchema(db);
      db.close();
    }
    writeFileSync(path.join(vp.dataDir, DATA_FILES.audit), "");
    const adb = openPlain(path.join(vp.dataDir, DATA_FILES.audit));
    ensureAuditSchema(adb);
    adb.prepare("INSERT OR REPLACE INTO audit_meta(k, v) VALUES ('tip', 'GENESIS')").run();
    adb.close();
    writeFileSync(domainFile(vp, "meta"), "");
    const mdb = openPlain(domainFile(vp, "meta"));
    ensureMetaSchema(mdb);
    mdb.close();
    return;
  }

  for (const domain of CLOSED_DOMAINS) {
    const db = openDomainDb(vp, domain);
    db.close();
  }
  {
    const db = openAuditDb(vp);
    const tip = db.prepare("SELECT v FROM audit_meta WHERE k = 'tip'").get() as
      | { v: string }
      | undefined;
    if (!tip) {
      db.prepare("INSERT INTO audit_meta(k, v) VALUES ('tip', 'GENESIS')").run();
    }
    db.close();
  }
  {
    const db = openDomainDb(vp, "meta");
    ensureMetaSchema(db);
    db.close();
  }
}

export function readDomain(vp: VaultPaths, domain: Domain): DomainStore {
  const db = openDomainDb(vp, domain);
  try {
    const rows = db.prepare("SELECT json FROM events").all() as Array<{ json: string }>;
    const frozenWeeks = db
      .prepare(
        `SELECT metric, week, max_sensitivity, min_bucket_size, not_before, count, avg, frozen_at
         FROM frozen_weeks`,
      )
      .all() as FrozenWeekRow[];
    return {
      events: rows.map((r) => JSON.parse(r.json) as StoredEvent),
      frozenWeeks,
    };
  } finally {
    db.close();
  }
}

export function writeDomain(vp: VaultPaths, domain: Domain, store: DomainStore): void {
  const db = openDomainDb(vp, domain);
  try {
    db.exec("DELETE FROM events");
    const ins = db.prepare("INSERT INTO events(id, json) VALUES (?, ?)");
    const tx = db.transaction((events: StoredEvent[]) => {
      for (const e of events) ins.run(e.id, JSON.stringify(e));
    });
    tx(store.events);
    // Check-then-insert: product no_replace trigger aborts INSERT OR IGNORE on a key.
    const exists = db.prepare(
      `SELECT 1 AS hit FROM frozen_weeks
       WHERE metric = ? AND week = ? AND max_sensitivity = ?
         AND min_bucket_size = ? AND not_before = ?`,
    );
    const freeze = db.prepare(
      `INSERT INTO frozen_weeks
         (metric, week, max_sensitivity, min_bucket_size, not_before, count, avg, frozen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of store.frozenWeeks) {
      if (
        exists.get(
          row.metric,
          row.week,
          row.max_sensitivity,
          row.min_bucket_size,
          row.not_before,
        )
      ) {
        continue;
      }
      freeze.run(
        row.metric,
        row.week,
        row.max_sensitivity,
        row.min_bucket_size,
        row.not_before,
        row.count,
        row.avg,
        row.frozen_at,
      );
    }
  } finally {
    db.close();
  }
}

export function readAudit(vp: VaultPaths): AuditStore {
  const db = openAuditDb(vp);
  try {
    const rows = db
      .prepare(
        "SELECT id, decision, token_id, ts, prev_hmac, hmac FROM audit_entries ORDER BY id ASC",
      )
      .all() as AuditRow[];
    const tipRow = db.prepare("SELECT v FROM audit_meta WHERE k = 'tip'").get() as
      | { v: string }
      | undefined;
    const last = rows[rows.length - 1];
    return { entries: rows, tip: tipRow?.v ?? last?.hmac ?? "GENESIS" };
  } finally {
    db.close();
  }
}

/**
 * Full rewrite — drops append-only triggers (same capability as file attacker),
 * then re-applies product audit migration so triggers remain for runtime.
 */
export function writeAudit(vp: VaultPaths, store: AuditStore): void {
  const db = openAuditDb(vp);
  try {
    dropAuditTriggers(db);
    db.exec("DELETE FROM audit_entries");
    const ins = db.prepare(
      "INSERT INTO audit_entries(id, decision, token_id, ts, prev_hmac, hmac) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const tx = db.transaction((entries: AuditRow[]) => {
      for (const e of entries) {
        ins.run(e.id, e.decision, e.token_id, e.ts, e.prev_hmac, e.hmac);
      }
    });
    tx(store.entries);
    db.prepare("INSERT OR REPLACE INTO audit_meta(k, v) VALUES ('tip', ?)").run(store.tip);
    // Restore product append-only triggers for subsequent runtime checks.
    db.exec(productMigrationSql("001_audit.sql"));
  } finally {
    db.close();
  }
}

/** Append-only INSERT of a single new row (respects product triggers). */
export function appendAuditRow(vp: VaultPaths, row: AuditRow, tip: string): void {
  const db = openAuditDb(vp);
  try {
    db.prepare(
      `INSERT INTO audit_entries(id, decision, token_id, ts, prev_hmac, hmac)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(row.id, row.decision, row.token_id, row.ts, row.prev_hmac, row.hmac);
    db.prepare("INSERT OR REPLACE INTO audit_meta(k, v) VALUES ('tip', ?)").run(tip);
  } finally {
    db.close();
  }
}

export function readMeta(vp: VaultPaths): MetaStore {
  const db = openDomainDb(vp, "meta");
  try {
    ensureMetaSchema(db);
    const rows = db.prepare("SELECT json FROM tokens").all() as Array<{ json: string }>;
    return { tokens: rows.map((r) => JSON.parse(r.json) as TokenRecord) };
  } finally {
    db.close();
  }
}

export function writeMeta(vp: VaultPaths, store: MetaStore): void {
  const db = openDomainDb(vp, "meta");
  try {
    ensureMetaSchema(db);
    db.exec("DELETE FROM tokens");
    const ins = db.prepare("INSERT INTO tokens(token_id, json) VALUES (?, ?)");
    const tx = db.transaction((tokens: TokenRecord[]) => {
      for (const t of tokens) ins.run(t.token_id, JSON.stringify(t));
    });
    tx(store.tokens);
  } finally {
    db.close();
  }
}
