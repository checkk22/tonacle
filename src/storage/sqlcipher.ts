import { hkdfSync } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import Database from "better-sqlite3-multiple-ciphers";
import type { Domain } from "../contracts/domain.js";
import { CLOSED_DOMAINS } from "../contracts/domain.js";
import { HKDF, SQLCIPHER } from "../contracts/keys.js";
import type { Tombstone } from "../contracts/records.js";
import {
  domainFloorMigrationSql,
  trustedMigrationSqlSet,
} from "./migrations/load.js";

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

export type TokenRow = {
  token_id: string;
  token_hash: string;
  kind: "mcp" | "ingest";
  grant_json: string;
  expires_at: string;
  revoked: number;
};

export type MetricStats = {
  count: number;
  avg: number | null;
};

/** Owner-only DB file. SQLite gives new journal/WAL/shm files the same mode. */
function restrictDbFiles(filePath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (existsSync(filePath + suffix)) chmodSync(filePath + suffix, 0o600);
  }
}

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
  /** Atomically append the row built from the current head and advance the tip. */
  appendAuditEntry(
    build: (head: AuditEntryRow | undefined, tip: string | undefined) => AuditEntryRow,
  ): void;
  readAuditSnapshot(): { rows: AuditEntryRow[]; tip: string | undefined };
  initAuditTip(genesis: string): void;
  installSensitivityFloor(floors: Readonly<Record<string, string>>): void;
  insertMetricRecord(
    row: RecordRow,
    point: { metric: string; value: number; ts: string },
  ): void;
  tombstoneRecord(marker: Tombstone): void;
  metricStats(
    metric: string,
    sensitivities: readonly string[],
    limit?: number,
  ): MetricStats;
  /** Live value for (source, metric, occurred_at), if any. */
  findLiveMetricValue(
    source: string,
    metric: string,
    occurredAt: string,
  ): number | undefined;
  /** Visible live points in insertion order (rowid). */
  listLiveMetricPoints(
    metric: string,
    sensitivities: readonly string[],
  ): { value: number; ts: string }[];
  /**
   * Atomically apply a CSV import batch. Same value → skip; different → throw;
   * missing → insert. Throws before any write on conflict.
   */
  importMetricBatch(
    source: string,
    sensitivity: string,
    rows: readonly {
      id: string;
      occurred_at: string;
      metric: string;
      value: number;
      created_at: string;
      line: number;
    }[],
  ): { imported: number; skipped: number };
  insertToken(row: TokenRow): void;
  findTokenByHash(tokenHash: string): TokenRow | undefined;
  revokeToken(tokenId: string): boolean;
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
  // Admin import while serve holds the same files open.
  db.pragma("busy_timeout = 5000");
  return db;
}

function seal(raw: RawDb): SealedSqlCipherDb {
  const trusted = trustedMigrationSqlSet();
  const readTip = (): string | undefined =>
    (
      raw.prepare(`SELECT v FROM audit_meta WHERE k = 'tip'`).get() as
        | { v: string }
        | undefined
    )?.v;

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
    appendAuditEntry(build): void {
      raw
        .transaction(() => {
          const head = raw
            .prepare(
              `SELECT id, decision, token_id, ts, prev_hmac, hmac
               FROM audit_entries ORDER BY id DESC LIMIT 1`,
            )
            .get() as AuditEntryRow | undefined;
          const row = build(head, readTip());
          sealed.insertAuditEntry(row);
          raw
            .prepare(`UPDATE audit_meta SET v = ? WHERE k = 'tip'`)
            .run(row.hmac);
        })
        .immediate();
    },
    readAuditSnapshot() {
      return raw.transaction(() => ({
        rows: sealed.selectAuditEntries(),
        tip: readTip(),
      }))();
    },
    initAuditTip(genesis): void {
      // Only seed a pristine log, so a deleted tip stays detectable.
      raw
        .prepare(
          `INSERT OR IGNORE INTO audit_meta (k, v)
           SELECT 'tip', ? WHERE NOT EXISTS (SELECT 1 FROM audit_entries)`,
        )
        .run(genesis);
    },
    installSensitivityFloor(floors): void {
      raw
        .transaction(() => {
          sealed.applyTrustedMigration(domainFloorMigrationSql());
          const insert = raw.prepare(
            `INSERT INTO sensitivity_floor (kind, floor) SELECT ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM sensitivity_floor WHERE kind = ?)`,
          );
          const read = raw.prepare(
            `SELECT floor FROM sensitivity_floor WHERE kind = ?`,
          );
          for (const [kind, floor] of Object.entries(floors)) {
            insert.run(kind, floor, kind);
            const stored = read.get(kind) as { floor: string } | undefined;
            if (stored?.floor !== floor) {
              throw new Error("stored sensitivity floor mismatch");
            }
          }
        })
        .immediate();
    },
    insertMetricRecord(row, point): void {
      raw.transaction(() => {
        sealed.insertRecord(row);
        sealed.insertMetricPoint({ record_id: row.id, ...point });
      })();
    },
    tombstoneRecord(marker): void {
      raw.transaction(() => {
        raw
          .prepare(
            `INSERT INTO tombstones (record_id, tombstoned_at, reason) VALUES (?, ?, ?)`,
          )
          .run(marker.record_id, marker.tombstoned_at, marker.reason ?? null);
        raw
          .prepare(`UPDATE records SET tombstoned_at = ? WHERE id = ?`)
          .run(marker.tombstoned_at, marker.record_id);
      })();
    },
    metricStats(metric, sensitivities, limit): MetricStats {
      const filter = `FROM metric_points m JOIN records r ON r.id = m.record_id
           WHERE m.metric = ? AND r.kind = 'metric' AND r.tombstoned_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.record_id = r.id)
             AND r.sensitivity IN (SELECT value FROM json_each(?))`;
      if (limit === undefined) {
        return raw
          .prepare(`SELECT COUNT(*) AS count, AVG(m.value) AS avg ${filter}`)
          .get(metric, JSON.stringify(sensitivities)) as MetricStats;
      }
      // Prefix in stable insertion order (metric_points.rowid).
      return raw
        .prepare(
          `SELECT COUNT(*) AS count, AVG(v) AS avg FROM (
             SELECT m.value AS v ${filter} ORDER BY m.rowid ASC LIMIT ?
           )`,
        )
        .get(metric, JSON.stringify(sensitivities), limit) as MetricStats;
    },
    findLiveMetricValue(source, metric, occurredAt): number | undefined {
      const row = raw
        .prepare(
          `SELECT m.value AS value
           FROM metric_points m JOIN records r ON r.id = m.record_id
           WHERE r.source = ? AND m.metric = ? AND r.occurred_at = ?
             AND r.kind = 'metric' AND r.tombstoned_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.record_id = r.id)`,
        )
        .get(source, metric, occurredAt) as { value: number } | undefined;
      return row?.value;
    },
    listLiveMetricPoints(metric, sensitivities): { value: number; ts: string }[] {
      return raw
        .prepare(
          `SELECT m.value AS value, m.ts AS ts
           FROM metric_points m JOIN records r ON r.id = m.record_id
           WHERE m.metric = ? AND r.kind = 'metric' AND r.tombstoned_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.record_id = r.id)
             AND r.sensitivity IN (SELECT value FROM json_each(?))
           ORDER BY m.rowid ASC`,
        )
        .all(metric, JSON.stringify(sensitivities)) as { value: number; ts: string }[];
    },
    importMetricBatch(source, sensitivity, rows): { imported: number; skipped: number } {
      return raw.transaction(() => {
        let imported = 0;
        let skipped = 0;
        for (const row of rows) {
          const existing = sealed.findLiveMetricValue(source, row.metric, row.occurred_at);
          if (existing !== undefined) {
            if (existing !== row.value) {
              throw new Error(`line ${row.line}: conflicting value`);
            }
            skipped += 1;
            continue;
          }
          sealed.insertMetricRecord(
            {
              id: row.id,
              kind: "metric",
              sensitivity,
              source,
              occurred_at: row.occurred_at,
              payload_json: JSON.stringify({
                metric: row.metric,
                value: row.value,
                ts: row.occurred_at,
              }),
              created_at: row.created_at,
              tombstoned_at: null,
            },
            { metric: row.metric, value: row.value, ts: row.occurred_at },
          );
          imported += 1;
        }
        return { imported, skipped };
      })();
    },
    insertToken(row): void {
      raw
        .prepare(
          `INSERT INTO tokens (token_id, token_hash, kind, grant_json, expires_at, revoked)
           VALUES (@token_id, @token_hash, @kind, @grant_json, @expires_at, @revoked)`,
        )
        .run(row);
    },
    findTokenByHash(tokenHash): TokenRow | undefined {
      return raw
        .prepare(
          `SELECT token_id, token_hash, kind, grant_json, expires_at, revoked
           FROM tokens WHERE token_hash = ?`,
        )
        .get(tokenHash) as TokenRow | undefined;
    },
    revokeToken(tokenId): boolean {
      return (
        raw.prepare(`UPDATE tokens SET revoked = 1 WHERE token_id = ?`).run(tokenId)
          .changes === 1
      );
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
  if (!opts.readonly) restrictDbFiles(filePath);
  const sealed = seal(openRaw(filePath, key, opts));
  if (!opts.readonly) restrictDbFiles(filePath);
  return sealed;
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

/** SQLCipher key for control.db — info `tonacle-control`. */
export function deriveControlKey(master: string | Uint8Array): Buffer {
  return Buffer.from(
    hkdfSync("sha256", master, HKDF.salt, HKDF.controlInfo, HKDF.length),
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
