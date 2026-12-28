import { hkdfSync } from "node:crypto";
import Database from "better-sqlite3-multiple-ciphers";
import type { Domain } from "../contracts/domain.js";
import { CLOSED_DOMAINS } from "../contracts/domain.js";
import { HKDF, SQLCIPHER } from "../contracts/keys.js";
import { trustedMigrationSqlSet } from "./migrations/load.js";

type RawDb = Database.Database;

const sealedBrand = Symbol("SealedSqlCipherDb");

export type AuditEntryRow = {
  id: number;
  decision: "allow" | "deny";
  token_id: string;
  ts: string;
  prev_hmac: string;
  hmac: string;
};

export type RecordRow = {
  id: string;
  kind: string;
  sensitivity: string;
  source: string;
  occurred_at: string;
  payload_json: string;
  created_at: string;
  tombstoned_at: string | null;
};

/**
 * Closed handle — never exposes better-sqlite3 Database.
 *
 * better-sqlite3-multiple-ciphers does not expose sqlite3_set_authorizer or
 * sqlite3_limit(SQLITE_LIMIT_ATTACHED); MAX_ATTACHED=10 is compile-time.
 * Defense: raw handle stays module-private; public API has no arbitrary SQL,
 * so ATTACH / VACUUM INTO / load_extension are unreachable.
 */
export type SealedSqlCipherDb = {
  readonly [sealedBrand]: true;
  applyTrustedMigration(sql: string): void;
  insertAuditEntry(row: AuditEntryRow): void;
  selectAuditEntries(): AuditEntryRow[];
  tryInsertOrReplaceAudit(row: AuditEntryRow): void;
  tryReplaceIntoAudit(row: AuditEntryRow): void;
  tryUpsertAuditOnConflict(row: AuditEntryRow): void;
  tryUpdateAuditDecision(id: number, decision: "allow" | "deny"): void;
  tryDeleteAudit(id: number): void;
  insertRecord(row: RecordRow): void;
  tryInsertOrReplaceRecord(row: RecordRow): void;
  tryDeleteRecord(id: string): void;
  tryUpdateRecordSensitivity(id: string, sensitivity: string): void;
  insertMetricPoint(row: {
    record_id: string;
    metric: string;
    value: number;
    ts: string;
  }): void;
  getMetricValue(recordId: string): number | undefined;
  tableInfo(table: string): { name: string }[];
  close(): void;
};

export function sqlcipherKeyPragma(key: Buffer | Uint8Array): string {
  const buf = Buffer.isBuffer(key) ? key : Buffer.from(key);
  return `key="x'${buf.toString("hex")}'"`;
}

function openRaw(
  filePath: string,
  key: Buffer | Uint8Array,
  opts: { readonly?: boolean } = {},
): RawDb {
  const db = new Database(filePath, {
    readonly: opts.readonly ?? false,
    fileMustExist: Boolean(opts.readonly),
  });
  db.pragma(`cipher='${SQLCIPHER.cipher}'`);
  db.pragma(sqlcipherKeyPragma(key));
  db.pragma("trusted_schema=OFF");
  db.pragma("recursive_triggers=ON");
  return db;
}

function seal(raw: RawDb): SealedSqlCipherDb {
  const trusted = trustedMigrationSqlSet();

  const sealed: SealedSqlCipherDb = {
    [sealedBrand]: true,
    applyTrustedMigration(sql: string): void {
      if (!trusted.has(sql)) {
        throw new Error("untrusted migration SQL rejected");
      }
      raw.exec(sql);
      raw.pragma("recursive_triggers=ON");
    },
    insertAuditEntry(row): void {
      raw
        .prepare(
          `INSERT INTO audit_entries (id, decision, token_id, ts, prev_hmac, hmac)
           VALUES (@id, @decision, @token_id, @ts, @prev_hmac, @hmac)`,
        )
        .run(row);
    },
    selectAuditEntries(): AuditEntryRow[] {
      return raw
        .prepare(
          `SELECT id, decision, token_id, ts, prev_hmac, hmac
           FROM audit_entries ORDER BY id ASC`,
        )
        .all() as AuditEntryRow[];
    },
    tryInsertOrReplaceAudit(row): void {
      raw
        .prepare(
          `INSERT OR REPLACE INTO audit_entries (id, decision, token_id, ts, prev_hmac, hmac)
           VALUES (@id, @decision, @token_id, @ts, @prev_hmac, @hmac)`,
        )
        .run(row);
    },
    tryReplaceIntoAudit(row): void {
      raw
        .prepare(
          `REPLACE INTO audit_entries (id, decision, token_id, ts, prev_hmac, hmac)
           VALUES (@id, @decision, @token_id, @ts, @prev_hmac, @hmac)`,
        )
        .run(row);
    },
    tryUpsertAuditOnConflict(row): void {
      raw
        .prepare(
          `INSERT INTO audit_entries (id, decision, token_id, ts, prev_hmac, hmac)
           VALUES (@id, @decision, @token_id, @ts, @prev_hmac, @hmac)
           ON CONFLICT(id) DO UPDATE SET decision = excluded.decision,
             token_id = excluded.token_id, ts = excluded.ts,
             prev_hmac = excluded.prev_hmac, hmac = excluded.hmac`,
        )
        .run(row);
    },
    tryUpdateAuditDecision(id, decision): void {
      raw
        .prepare(`UPDATE audit_entries SET decision = ? WHERE id = ?`)
        .run(decision, id);
    },
    tryDeleteAudit(id): void {
      raw.prepare(`DELETE FROM audit_entries WHERE id = ?`).run(id);
    },
    insertRecord(row): void {
      raw
        .prepare(
          `INSERT INTO records (id, kind, sensitivity, source, occurred_at, payload_json, created_at, tombstoned_at)
           VALUES (@id, @kind, @sensitivity, @source, @occurred_at, @payload_json, @created_at, @tombstoned_at)`,
        )
        .run(row);
    },
    tryInsertOrReplaceRecord(row): void {
      raw
        .prepare(
          `INSERT OR REPLACE INTO records (id, kind, sensitivity, source, occurred_at, payload_json, created_at, tombstoned_at)
           VALUES (@id, @kind, @sensitivity, @source, @occurred_at, @payload_json, @created_at, @tombstoned_at)`,
        )
        .run(row);
    },
    tryDeleteRecord(id): void {
      raw.prepare(`DELETE FROM records WHERE id = ?`).run(id);
    },
    tryUpdateRecordSensitivity(id, sensitivity): void {
      raw
        .prepare(`UPDATE records SET sensitivity = ? WHERE id = ?`)
        .run(sensitivity, id);
    },
    insertMetricPoint(row): void {
      raw
        .prepare(
          `INSERT INTO metric_points (record_id, metric, value, ts) VALUES (@record_id, @metric, @value, @ts)`,
        )
        .run(row);
    },
    getMetricValue(recordId): number | undefined {
      const row = raw
        .prepare(`SELECT value FROM metric_points WHERE record_id = ?`)
        .get(recordId) as { value: number } | undefined;
      return row?.value;
    },
    tableInfo(table): { name: string }[] {
      if (!/^[a-z_][a-z0-9_]*$/i.test(table)) {
        throw new Error("invalid table name");
      }
      return raw.prepare(`PRAGMA table_info(${table})`).all() as {
        name: string;
      }[];
    },
    close(): void {
      raw.close();
    },
  };

  return Object.freeze(sealed);
}

/** Open a sealed SQLCipher DB. Raw better-sqlite3 handle never leaves this module. */
export function openSqlCipher(
  filePath: string,
  key: Buffer | Uint8Array,
  opts: { readonly?: boolean } = {},
): SealedSqlCipherDb {
  return seal(openRaw(filePath, key, opts));
}

export function deriveDomainKey(
  master: string | Uint8Array,
  domain: Domain,
): Buffer {
  if (!(CLOSED_DOMAINS as readonly string[]).includes(domain)) {
    throw new Error(`unknown domain: ${domain}`);
  }
  const ikm =
    typeof master === "string" ? Buffer.from(master, "utf8") : Buffer.from(master);
  return Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      Buffer.from(HKDF.salt, "utf8"),
      Buffer.from(HKDF.domainInfo(domain), "utf8"),
      HKDF.length,
    ),
  );
}

/** SQLCipher key for audit.db — info `tonacle-audit-hmac` (harness crypto-probe aligned). */
export function deriveAuditKey(master: string | Uint8Array): Buffer {
  const ikm =
    typeof master === "string" ? Buffer.from(master, "utf8") : Buffer.from(master);
  return Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      Buffer.from(HKDF.salt, "utf8"),
      Buffer.from(HKDF.auditInfo, "utf8"),
      HKDF.length,
    ),
  );
}

/** Distinct HMAC key for the audit chain — info `tonacle-audit-chain-hmac`. */
export function deriveAuditChainHmacKey(master: string | Uint8Array): Buffer {
  const ikm =
    typeof master === "string" ? Buffer.from(master, "utf8") : Buffer.from(master);
  return Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      Buffer.from(HKDF.salt, "utf8"),
      Buffer.from(HKDF.auditChainInfo, "utf8"),
      HKDF.length,
    ),
  );
}

export function isSealedSqlCipherDb(value: unknown): value is SealedSqlCipherDb {
  return (
    typeof value === "object" &&
    value !== null &&
    sealedBrand in value &&
    (value as SealedSqlCipherDb)[sealedBrand] === true
  );
}
