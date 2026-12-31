import { hkdfSync } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import Database from "better-sqlite3-multiple-ciphers";
import { isoWeekUtc } from "../contracts/aggregate.js";
import { isDerivedDailyMetric } from "../contracts/derived-daily-metric.js";
import type { Domain } from "../contracts/domain.js";
import { CLOSED_DOMAINS } from "../contracts/domain.js";
import { HKDF, SQLCIPHER } from "../contracts/keys.js";
import type { Tombstone } from "../contracts/records.js";
import {
  domainFloorMigrationSql,
  domainMigrationSql,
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
  /** Server wall clock at mint; never a policy field. */
  issued_at: string;
  revoked: number;
};

export type MetricStats = {
  count: number;
  avg: number | null;
};

export type FrozenWeekKey = {
  metric: string;
  week: string;
  max_sensitivity: string;
  min_bucket_size: number;
  not_before: string;
};

export type FrozenWeekRow = FrozenWeekKey & {
  count: number;
  avg: number;
  frozen_at: string;
};

export type FrozenStateWeekKey = {
  state: string;
  week: string;
  max_sensitivity: string;
  min_bucket_size: number;
  not_before: string;
};

export type FrozenStateWeekRow = FrozenStateWeekKey & {
  counts_json: string;
  frozen_at: string;
};

export type ImportCounts = {
  imported: number;
  skipped: number;
  /**
   * Newly stored points whose ISO week is already frozen for that metric under
   * any policy key. Admin-local only — not exposed on the MCP surface.
   */
  excluded_frozen: number;
  /**
   * Existing derived-daily import keys whose value was updated by a later
   * ExportDate. Always 0 for CSV / MQTT / ingest and for point metrics.
   */
  replaced: number;
  /**
   * Existing derived-daily keys ignored because the incoming ExportDate is
   * older than or equal to the ExportDate that produced the stored total.
   */
  stale_export_skipped: number;
  /**
   * Derived-daily keys whose existing row is a raw (non-origin-tagged) point.
   * The raw value is kept; `--allow-older-export` never overrides this.
   */
  manual_point_kept: number;
  /**
   * Derived-daily keys rewritten because `--allow-older-export` accepted an
   * older or equal ExportDate. Always 0 unless that flag is set.
   */
  forced_older: number;
};

/** Provenance for an Apple Health derived daily total (origin-tagged in SQL). */
export type DerivedDailyOrigin = {
  readonly localDay: string;
  /** Canonical UTC ExportDate instant that produced this total. */
  readonly exportAt: string;
  /** When true, an older/equal ExportDate may replace this derived day. */
  readonly allowOlder?: boolean;
};

export type ImportMetricPoint = {
  readonly series: "metric";
  readonly metric: string;
  readonly value: number;
  readonly ts: string;
};

export type ImportStatePoint = {
  readonly series: "state";
  readonly metric: string;
  readonly value: string;
  readonly ts: string;
};

export type ImportPoint = ImportMetricPoint | ImportStatePoint;

export type ImportEntry = {
  row: RecordRow;
  point: ImportPoint;
  /** Present only for Apple Health derived daily totals. */
  readonly derivedDaily?: DerivedDailyOrigin;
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
  insertStatePoint(row: {
    record_id: string;
    state: string;
    value: string;
    ts: string;
  }): void;
  getMetricValue(recordId: string): number | undefined;
  /** Atomically append the row built from the current head and advance the tip. */
  appendAuditEntry(
    build: (head: AuditEntryRow | undefined, tip: string | undefined) => AuditEntryRow,
  ): void;
  readAuditSnapshot(): { rows: AuditEntryRow[]; tip: string | undefined };
  initAuditTip(genesis: string): void;
  /** Count and tip of the audit log. */
  auditLogState(): { count: number; tip: string | undefined };
  installSensitivityFloor(floors: Readonly<Record<string, string>>): void;
  /**
   * Domain schema, sensitivity floor, and `verify` in one IMMEDIATE transaction.
   * A crash before commit leaves the file empty.
   */
  initializeDomain(
    floors: Readonly<Record<string, string>>,
    verify: () => void,
  ): void;
  readAuditAnchor():
    | { entry_count: number; tip_hmac: string; reset_count: number }
    | undefined;
  seedAuditAnchor(genesis: string): void;
  writeAuditAnchor(entryCount: number, tipHmac: string): void;
  /** Declared reset: may lower entry_count while advancing reset_count. */
  resetAuditAnchor(entryCount: number, tipHmac: string): void;
  insertMetricRecord(
    row: RecordRow,
    point: { metric: string; value: number; ts: string },
  ): void;
  insertStateRecord(
    row: RecordRow,
    point: { state: string; value: string; ts: string },
  ): void;
  /**
   * All-or-nothing import. Known key with the same value and sensitivity is
   * skipped; any other difference throws `onConflict(index)`. `beforeCommit`
   * runs inside the transaction, including when every row was skipped.
   */
  /** True when `(source, metric, occurred_at)` already occupies an import key. */
  hasImportKey(source: string, metric: string, occurred_at: string): boolean;
  importMetricRecords(
    entries: readonly ImportEntry[],
    onConflict: (index: number) => Error,
    beforeCommit: (counts: ImportCounts) => void,
  ): ImportCounts;
  /**
   * Same semantics as `importMetricRecords`, but rows are accepted one-by-one
   * from an async producer inside a single `BEGIN IMMEDIATE` transaction.
   * INSERT statements are prepared once for the sealed connection.
   */
  importMetricRecordsStreaming(
    produce: (accept: (entry: ImportEntry) => void) => Promise<void>,
    onConflict: (index: number) => Error,
    beforeCommit: (counts: ImportCounts) => void,
  ): Promise<ImportCounts>;
  /** Visible live points in insertion order (`ts >= notBefore` and `ts < notAfter` when set). */
  listMetricPoints(
    metric: string,
    sensitivities: readonly string[],
    notBefore: string,
    notAfter?: string,
  ): { value: number; ts: string }[];
  listStatePoints(
    state: string,
    sensitivities: readonly string[],
    notBefore: string,
    notAfter?: string,
  ): { value: string; ts: string; sensitivity: string }[];
  hasStateSeries(name: string): boolean;
  hasMetricSeries(name: string): boolean;
  tombstoneRecord(marker: Tombstone): void;
  metricStats(
    metric: string,
    sensitivities: readonly string[],
    notBefore: string,
    notAfter?: string,
    limit?: number,
  ): MetricStats;
  getFrozenWeek(key: FrozenWeekKey): { count: number; avg: number } | undefined;
  /** True if any policy key has frozen this metric+week. */
  hasFrozenWeek(metric: string, week: string): boolean;
  /**
   * BEGIN IMMEDIATE check-then-insert; always returns the stored snapshot.
   * Concurrent writers wait on busy_timeout rather than SQLITE_BUSY.
   */
  freezeWeek(row: FrozenWeekRow): { count: number; avg: number };
  getFrozenStateWeek(key: FrozenStateWeekKey): { counts_json: string } | undefined;
  hasFrozenStateWeek(state: string, week: string): boolean;
  freezeStateWeek(row: FrozenStateWeekRow): { counts_json: string };
  tryInsertOrReplaceFrozenWeek(row: FrozenWeekRow): void;
  tryInsertOrReplaceFrozenWeekByRowid(rowid: number, row: FrozenWeekRow): void;
  tryUpdateFrozenWeekAvg(key: FrozenWeekKey, avg: number): void;
  tryDeleteFrozenWeek(key: FrozenWeekKey): void;
  insertToken(row: TokenRow): void;
  findTokenByHash(tokenHash: string): TokenRow | undefined;
  findTokenById(tokenId: string): TokenRow | undefined;
  listTokenGrants(): { kind: string; grant_json: string }[];
  listDistinctSources(): string[];
  revokeToken(tokenId: string): boolean;
  /** Run `fn` inside a single SQLite transaction on this sealed handle. */
  transaction<T>(fn: () => T): T;
  tableInfo(table: string): { name: string }[];
  /** User objects from sqlite_schema (tables, indexes, triggers, views). */
  schemaObjects(): { type: string; name: string; tbl_name: string; sql: string | null }[];
  /** `pragma_table_list.wr`: 1 when the table is WITHOUT ROWID. */
  tableWithoutRowid(table: string): boolean;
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
  db.pragma("busy_timeout=5000");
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

  // Lazy prepare-once (after migrations). Re-preparing per row was a multi-GB RSS sink.
  type NamedStmt = { run: (row: object) => unknown };
  type PositionalStmt = {
    run: (...params: unknown[]) => unknown;
    get: (...params: unknown[]) => unknown;
  };
  let stmtInsertRecord: NamedStmt | undefined;
  let stmtInsertMetricPoint: NamedStmt | undefined;
  let stmtInsertStatePoint: NamedStmt | undefined;
  let stmtFindImportKey: PositionalStmt | undefined;
  let stmtClaimImportKey: PositionalStmt | undefined;
  let stmtFindDerived: PositionalStmt | undefined;
  let stmtClaimDerived: PositionalStmt | undefined;
  let stmtUpdateDerivedExport: PositionalStmt | undefined;
  let stmtWeekFrozen: PositionalStmt | undefined;
  let stmtUpdatePoint: PositionalStmt | undefined;
  let stmtUpdatePayload: PositionalStmt | undefined;

  const insertRecordStmt = (): NamedStmt => {
    stmtInsertRecord ??= raw.prepare(
      `INSERT INTO records (id, kind, sensitivity, source, occurred_at, payload_json, created_at, tombstoned_at)
       VALUES (@id, @kind, @sensitivity, @source, @occurred_at, @payload_json, @created_at, @tombstoned_at)`,
    ) as NamedStmt;
    return stmtInsertRecord;
  };
  const insertMetricPointStmt = (): NamedStmt => {
    stmtInsertMetricPoint ??= raw.prepare(
      `INSERT INTO metric_points (record_id, metric, value, ts) VALUES (@record_id, @metric, @value, @ts)`,
    ) as NamedStmt;
    return stmtInsertMetricPoint;
  };
  const insertStatePointStmt = (): NamedStmt => {
    stmtInsertStatePoint ??= raw.prepare(
      `INSERT INTO state_points (record_id, state, value, ts) VALUES (@record_id, @state, @value, @ts)`,
    ) as NamedStmt;
    return stmtInsertStatePoint;
  };
  const findImportKeyStmt = (): PositionalStmt => {
    stmtFindImportKey ??= raw.prepare(
      `SELECT k.record_id AS record_id, r.kind AS kind, r.sensitivity AS sensitivity,
              m.value AS metric_value, s.value AS state_value
       FROM import_keys k
       JOIN records r ON r.id = k.record_id
       LEFT JOIN metric_points m ON m.record_id = k.record_id
       LEFT JOIN state_points s ON s.record_id = k.record_id
       WHERE k.source = ? AND k.metric = ? AND k.occurred_at = ?`,
    ) as PositionalStmt;
    return stmtFindImportKey;
  };
  const claimImportKeyStmt = (): PositionalStmt => {
    stmtClaimImportKey ??= raw.prepare(
      `INSERT INTO import_keys (source, metric, occurred_at, record_id) VALUES (?, ?, ?, ?)`,
    ) as PositionalStmt;
    return stmtClaimImportKey;
  };
  const findDerivedStmt = (): PositionalStmt => {
    stmtFindDerived ??= raw.prepare(
      `SELECT export_at AS export_at FROM derived_daily_points WHERE record_id = ?`,
    ) as PositionalStmt;
    return stmtFindDerived;
  };
  const claimDerivedStmt = (): PositionalStmt => {
    stmtClaimDerived ??= raw.prepare(
      `INSERT INTO derived_daily_points (record_id, source, metric, local_day, export_at)
       VALUES (?, ?, ?, ?, ?)`,
    ) as PositionalStmt;
    return stmtClaimDerived;
  };
  const updateDerivedExportStmt = (): PositionalStmt => {
    stmtUpdateDerivedExport ??= raw.prepare(
      `UPDATE derived_daily_points SET export_at = ? WHERE record_id = ?`,
    ) as PositionalStmt;
    return stmtUpdateDerivedExport;
  };
  const weekFrozenStmt = (): PositionalStmt => {
    stmtWeekFrozen ??= raw.prepare(
      `SELECT 1 AS hit FROM frozen_weeks WHERE metric = ? AND week = ? LIMIT 1`,
    ) as PositionalStmt;
    return stmtWeekFrozen;
  };
  const updatePointStmt = (): PositionalStmt => {
    stmtUpdatePoint ??= raw.prepare(
      `UPDATE metric_points SET value = ? WHERE record_id = ?`,
    ) as PositionalStmt;
    return stmtUpdatePoint;
  };
  const updatePayloadStmt = (): PositionalStmt => {
    stmtUpdatePayload ??= raw.prepare(
      `UPDATE records SET payload_json = ? WHERE id = ?`,
    ) as PositionalStmt;
    return stmtUpdatePayload;
  };

  const emptyCounts = (): ImportCounts => ({
    imported: 0,
    skipped: 0,
    excluded_frozen: 0,
    replaced: 0,
    stale_export_skipped: 0,
    manual_point_kept: 0,
    forced_older: 0,
  });

  const acceptImportEntry = (
    entry: ImportEntry,
    index: number,
    counts: ImportCounts,
    onConflict: (index: number) => Error,
  ): void => {
    const { row, point, derivedDaily } = entry;
    const known = findImportKeyStmt().get(row.source, point.metric, row.occurred_at) as
      | {
          record_id: string;
          kind: string;
          sensitivity: string;
          metric_value: number | null;
          state_value: string | null;
        }
      | undefined;
    if (known) {
      const sameMetric =
        point.series === "metric" &&
        known.kind === "metric" &&
        known.metric_value === point.value;
      const sameState =
        point.series === "state" &&
        known.kind === "state" &&
        known.state_value === point.value;
      const sameValue =
        (sameMetric || sameState) && known.sensitivity === row.sensitivity;
      // Derived daily path: origin tag required; raw points are never replaced.
      if (
        point.series === "metric" &&
        derivedDaily !== undefined &&
        isDerivedDailyMetric(point.metric)
      ) {
        const origin = findDerivedStmt().get(known.record_id) as
          | { export_at: string }
          | undefined;
        if (!origin) {
          counts.manual_point_kept += 1;
          return;
        }
        if (sameValue) {
          // Advance provenance so an intermediate older export cannot overwrite.
          if (derivedDaily.exportAt > origin.export_at) {
            updateDerivedExportStmt().run(derivedDaily.exportAt, known.record_id);
          }
          counts.skipped += 1;
          return;
        }
        const stale = derivedDaily.exportAt <= origin.export_at;
        if (stale && derivedDaily.allowOlder !== true) {
          counts.stale_export_skipped += 1;
          return;
        }
        const week = isoWeekUtc(new Date(point.ts));
        if (
          known.sensitivity === row.sensitivity &&
          !weekFrozenStmt().get(point.metric, week)
        ) {
          updatePointStmt().run(point.value, known.record_id);
          updatePayloadStmt().run(row.payload_json, known.record_id);
          updateDerivedExportStmt().run(derivedDaily.exportAt, known.record_id);
          if (stale) counts.forced_older += 1;
          else counts.replaced += 1;
          return;
        }
        throw onConflict(index);
      }
      if (sameValue) {
        counts.skipped += 1;
        return;
      }
      throw onConflict(index);
    }
    insertRecordStmt().run(row);
    if (point.series === "metric") {
      insertMetricPointStmt().run({
        record_id: row.id,
        metric: point.metric,
        value: point.value,
        ts: point.ts,
      });
    } else {
      insertStatePointStmt().run({
        record_id: row.id,
        state: point.metric,
        value: point.value,
        ts: point.ts,
      });
      raw
        .prepare(`INSERT OR IGNORE INTO state_series (name) VALUES (?)`)
        .run(point.metric);
    }
    claimImportKeyStmt().run(row.source, point.metric, row.occurred_at, row.id);
    if (
      point.series === "metric" &&
      derivedDaily !== undefined &&
      isDerivedDailyMetric(point.metric)
    ) {
      claimDerivedStmt().run(
        row.id,
        row.source,
        point.metric,
        derivedDaily.localDay,
        derivedDaily.exportAt,
      );
    }
    counts.imported += 1;
    const week = isoWeekUtc(new Date(point.ts));
    if (point.series === "metric") {
      if (weekFrozenStmt().get(point.metric, week)) counts.excluded_frozen += 1;
    } else if (
      raw
        .prepare(
          `SELECT 1 AS hit FROM frozen_state_weeks WHERE state = ? AND week = ? LIMIT 1`,
        )
        .get(point.metric, week) !== undefined
    ) {
      counts.excluded_frozen += 1;
    }
  };

  const seedFloors = (floors: Readonly<Record<string, string>>): void => {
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
  };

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
      insertRecordStmt().run(row);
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
      insertMetricPointStmt().run(row);
    },
    insertStatePoint(row): void {
      insertStatePointStmt().run(row);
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
    auditLogState() {
      const count = (
        raw.prepare(`SELECT COUNT(*) AS n FROM audit_entries`).get() as { n: number }
      ).n;
      return { count, tip: readTip() };
    },
    installSensitivityFloor(floors): void {
      raw
        .transaction(() => {
          sealed.applyTrustedMigration(domainFloorMigrationSql());
          seedFloors(floors);
        })
        .immediate();
    },
    initializeDomain(floors, verify): void {
      raw
        .transaction(() => {
          sealed.applyTrustedMigration(domainMigrationSql());
          sealed.applyTrustedMigration(domainFloorMigrationSql());
          seedFloors(floors);
          verify();
        })
        .immediate();
    },
    readAuditAnchor() {
      return raw
        .prepare(
          `SELECT entry_count, tip_hmac, reset_count FROM audit_anchor WHERE id = 1`,
        )
        .get() as
        | { entry_count: number; tip_hmac: string; reset_count: number }
        | undefined;
    },
    seedAuditAnchor(genesis): void {
      raw
        .prepare(
          `INSERT OR IGNORE INTO audit_anchor (id, entry_count, tip_hmac, reset_count)
           VALUES (1, 0, ?, 0)`,
        )
        .run(genesis);
    },
    writeAuditAnchor(entryCount, tipHmac): void {
      const changed = raw
        .prepare(
          `UPDATE audit_anchor SET entry_count = ?, tip_hmac = ? WHERE id = 1`,
        )
        .run(entryCount, tipHmac).changes;
      if (changed !== 1) throw new Error("audit anchor missing");
    },
    resetAuditAnchor(entryCount, tipHmac): void {
      const changed = raw
        .prepare(
          `UPDATE audit_anchor
           SET entry_count = ?, tip_hmac = ?, reset_count = reset_count + 1
           WHERE id = 1`,
        )
        .run(entryCount, tipHmac).changes;
      if (changed !== 1) throw new Error("audit anchor missing");
    },
    insertMetricRecord(row, point): void {
      raw.transaction(() => {
        sealed.insertRecord(row);
        sealed.insertMetricPoint({ record_id: row.id, ...point });
      })();
    },
    insertStateRecord(row, point): void {
      raw.transaction(() => {
        sealed.insertRecord(row);
        sealed.insertStatePoint({ record_id: row.id, ...point });
        raw.prepare(`INSERT OR IGNORE INTO state_series (name) VALUES (?)`).run(point.state);
      })();
    },
    hasImportKey(source, metric, occurred_at): boolean {
      return findImportKeyStmt().get(source, metric, occurred_at) !== undefined;
    },
    importMetricRecords(entries, onConflict, beforeCommit): ImportCounts {
      return raw
        .transaction(() => {
          const counts = emptyCounts();
          entries.forEach((entry, index) => {
            acceptImportEntry(entry, index, counts, onConflict);
          });
          beforeCommit(counts);
          return counts;
        })
        .immediate();
    },
    async importMetricRecordsStreaming(produce, onConflict, beforeCommit): Promise<ImportCounts> {
      // Explicit BEGIN so the async sax producer can accept() between ticks.
      raw.exec("BEGIN IMMEDIATE");
      const counts = emptyCounts();
      let index = 0;
      try {
        // Bound page cache during large streaming imports (keeps RSS predictable).
        raw.pragma("cache_size=-65536"); // 64 MiB
        await produce((entry) => {
          acceptImportEntry(entry, index, counts, onConflict);
          index += 1;
        });
        beforeCommit(counts);
        raw.exec("COMMIT");
        return counts;
      } catch (err) {
        try {
          raw.exec("ROLLBACK");
        } catch {
          /* already rolled back */
        }
        throw err;
      }
    },
    listMetricPoints(metric, sensitivities, notBefore, notAfter) {
      if (notAfter === undefined) {
        return raw
          .prepare(
            `SELECT m.value AS value, m.ts AS ts
             FROM metric_points m JOIN records r ON r.id = m.record_id
             WHERE m.metric = ? AND r.kind = 'metric' AND r.tombstoned_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.record_id = r.id)
               AND r.sensitivity IN (SELECT value FROM json_each(?))
               AND m.ts >= ?
             ORDER BY m.rowid ASC`,
          )
          .all(metric, JSON.stringify(sensitivities), notBefore) as {
          value: number;
          ts: string;
        }[];
      }
      return raw
        .prepare(
          `SELECT m.value AS value, m.ts AS ts
           FROM metric_points m JOIN records r ON r.id = m.record_id
           WHERE m.metric = ? AND r.kind = 'metric' AND r.tombstoned_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.record_id = r.id)
             AND r.sensitivity IN (SELECT value FROM json_each(?))
             AND m.ts >= ? AND m.ts < ?
           ORDER BY m.rowid ASC`,
        )
        .all(metric, JSON.stringify(sensitivities), notBefore, notAfter) as {
        value: number;
        ts: string;
      }[];
    },
    listStatePoints(state, sensitivities, notBefore, notAfter) {
      if (notAfter === undefined) {
        return raw
          .prepare(
            `SELECT s.value AS value, s.ts AS ts, r.sensitivity AS sensitivity
             FROM state_points s JOIN records r ON r.id = s.record_id
             WHERE s.state = ? AND r.kind = 'state' AND r.tombstoned_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.record_id = r.id)
               AND r.sensitivity IN (SELECT value FROM json_each(?))
               AND s.ts >= ?
             ORDER BY s.rowid ASC`,
          )
          .all(state, JSON.stringify(sensitivities), notBefore) as {
          value: string;
          ts: string;
          sensitivity: string;
        }[];
      }
      return raw
        .prepare(
          `SELECT s.value AS value, s.ts AS ts, r.sensitivity AS sensitivity
           FROM state_points s JOIN records r ON r.id = s.record_id
           WHERE s.state = ? AND r.kind = 'state' AND r.tombstoned_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.record_id = r.id)
             AND r.sensitivity IN (SELECT value FROM json_each(?))
             AND s.ts >= ?
             AND s.ts < ?
           ORDER BY s.rowid ASC`,
        )
        .all(state, JSON.stringify(sensitivities), notBefore, notAfter) as {
        value: string;
        ts: string;
        sensitivity: string;
      }[];
    },
    hasStateSeries(name) {
      return (
        raw.prepare(`SELECT 1 AS hit FROM state_series WHERE name = ?`).get(name) !==
        undefined
      );
    },
    hasMetricSeries(name) {
      return (
        raw
          .prepare(`SELECT 1 AS hit FROM metric_points WHERE metric = ? LIMIT 1`)
          .get(name) !== undefined
      );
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
    metricStats(metric, sensitivities, notBefore, notAfter, limit): MetricStats {
      const upper = notAfter === undefined ? "" : " AND m.ts < ?";
      const filter = `FROM metric_points m JOIN records r ON r.id = m.record_id
           WHERE m.metric = ? AND r.kind = 'metric' AND r.tombstoned_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.record_id = r.id)
             AND r.sensitivity IN (SELECT value FROM json_each(?))
             AND m.ts >= ?${upper}`;
      const sens = JSON.stringify(sensitivities);
      if (limit === undefined) {
        return (
          notAfter === undefined
            ? raw.prepare(`SELECT COUNT(*) AS count, AVG(m.value) AS avg ${filter}`).get(
                metric,
                sens,
                notBefore,
              )
            : raw.prepare(`SELECT COUNT(*) AS count, AVG(m.value) AS avg ${filter}`).get(
                metric,
                sens,
                notBefore,
                notAfter,
              )
        ) as MetricStats;
      }
      // Prefix in stable insertion order (metric_points.rowid).
      return (
        notAfter === undefined
          ? raw
              .prepare(
                `SELECT COUNT(*) AS count, AVG(v) AS avg FROM (
             SELECT m.value AS v ${filter} ORDER BY m.rowid ASC LIMIT ?
           )`,
              )
              .get(metric, sens, notBefore, limit)
          : raw
              .prepare(
                `SELECT COUNT(*) AS count, AVG(v) AS avg FROM (
             SELECT m.value AS v ${filter} ORDER BY m.rowid ASC LIMIT ?
           )`,
              )
              .get(metric, sens, notBefore, notAfter, limit)
      ) as MetricStats;
    },
    getFrozenWeek(key) {
      return raw
        .prepare(
          `SELECT count, avg FROM frozen_weeks
           WHERE metric = ? AND week = ? AND max_sensitivity = ?
             AND min_bucket_size = ? AND not_before = ?`,
        )
        .get(
          key.metric,
          key.week,
          key.max_sensitivity,
          key.min_bucket_size,
          key.not_before,
        ) as { count: number; avg: number } | undefined;
    },
    hasFrozenWeek(metric, week) {
      return (
        raw
          .prepare(
            `SELECT 1 AS hit FROM frozen_weeks WHERE metric = ? AND week = ? LIMIT 1`,
          )
          .get(metric, week) !== undefined
      );
    },
    freezeWeek(row) {
      return raw
        .transaction(() => {
          const existing = sealed.getFrozenWeek(row);
          if (existing) return existing;
          raw
            .prepare(
              `INSERT INTO frozen_weeks
                 (metric, week, max_sensitivity, min_bucket_size, not_before, count, avg, frozen_at)
               VALUES
                 (@metric, @week, @max_sensitivity, @min_bucket_size, @not_before, @count, @avg, @frozen_at)`,
            )
            .run(row);
          const stored = sealed.getFrozenWeek(row);
          if (!stored) throw new Error("frozen_weeks insert produced no row");
          return stored;
        })
        .immediate();
    },
    getFrozenStateWeek(key) {
      return raw
        .prepare(
          `SELECT counts_json FROM frozen_state_weeks
           WHERE state = ? AND week = ? AND max_sensitivity = ?
             AND min_bucket_size = ? AND not_before = ?`,
        )
        .get(
          key.state,
          key.week,
          key.max_sensitivity,
          key.min_bucket_size,
          key.not_before,
        ) as { counts_json: string } | undefined;
    },
    hasFrozenStateWeek(state, week) {
      return (
        raw
          .prepare(
            `SELECT 1 AS hit FROM frozen_state_weeks WHERE state = ? AND week = ? LIMIT 1`,
          )
          .get(state, week) !== undefined
      );
    },
    freezeStateWeek(row) {
      return raw
        .transaction(() => {
          const existing = sealed.getFrozenStateWeek(row);
          if (existing) return existing;
          raw
            .prepare(
              `INSERT INTO frozen_state_weeks
                 (state, week, max_sensitivity, min_bucket_size, not_before, counts_json, frozen_at)
               VALUES
                 (@state, @week, @max_sensitivity, @min_bucket_size, @not_before, @counts_json, @frozen_at)`,
            )
            .run(row);
          const stored = sealed.getFrozenStateWeek(row);
          if (!stored) throw new Error("frozen_state_weeks insert produced no row");
          return stored;
        })
        .immediate();
    },
    tryInsertOrReplaceFrozenWeek(row): void {
      raw
        .prepare(
          `INSERT OR REPLACE INTO frozen_weeks
             (metric, week, max_sensitivity, min_bucket_size, not_before, count, avg, frozen_at)
           VALUES
             (@metric, @week, @max_sensitivity, @min_bucket_size, @not_before, @count, @avg, @frozen_at)`,
        )
        .run(row);
    },
    tryInsertOrReplaceFrozenWeekByRowid(rowid, row): void {
      raw
        .prepare(
          `INSERT OR REPLACE INTO frozen_weeks
             (rowid, metric, week, max_sensitivity, min_bucket_size, not_before, count, avg, frozen_at)
           VALUES
             (@rowid, @metric, @week, @max_sensitivity, @min_bucket_size, @not_before, @count, @avg, @frozen_at)`,
        )
        .run({ ...row, rowid });
    },
    tryUpdateFrozenWeekAvg(key, avg): void {
      raw
        .prepare(
          `UPDATE frozen_weeks SET avg = ?
           WHERE metric = ? AND week = ? AND max_sensitivity = ?
             AND min_bucket_size = ? AND not_before = ?`,
        )
        .run(
          avg,
          key.metric,
          key.week,
          key.max_sensitivity,
          key.min_bucket_size,
          key.not_before,
        );
    },
    tryDeleteFrozenWeek(key): void {
      raw
        .prepare(
          `DELETE FROM frozen_weeks
           WHERE metric = ? AND week = ? AND max_sensitivity = ?
             AND min_bucket_size = ? AND not_before = ?`,
        )
        .run(
          key.metric,
          key.week,
          key.max_sensitivity,
          key.min_bucket_size,
          key.not_before,
        );
    },
    insertToken(row): void {
      raw
        .prepare(
          `INSERT INTO tokens (token_id, token_hash, kind, grant_json, expires_at, issued_at, revoked)
           VALUES (@token_id, @token_hash, @kind, @grant_json, @expires_at, @issued_at, @revoked)`,
        )
        .run(row);
    },
    findTokenByHash(tokenHash): TokenRow | undefined {
      return raw
        .prepare(
          `SELECT token_id, token_hash, kind, grant_json, expires_at, issued_at, revoked
           FROM tokens WHERE token_hash = ?`,
        )
        .get(tokenHash) as TokenRow | undefined;
    },
    findTokenById(tokenId): TokenRow | undefined {
      return raw
        .prepare(
          `SELECT token_id, token_hash, kind, grant_json, expires_at, issued_at, revoked
           FROM tokens WHERE token_id = ?`,
        )
        .get(tokenId) as TokenRow | undefined;
    },
    listTokenGrants(): { kind: string; grant_json: string }[] {
      return raw
        .prepare(`SELECT kind, grant_json FROM tokens`)
        .all() as { kind: string; grant_json: string }[];
    },
    listDistinctSources(): string[] {
      const rows = raw
        .prepare(
          `SELECT source FROM records
           UNION SELECT source FROM import_keys
           UNION SELECT source FROM derived_daily_points`,
        )
        .all() as { source: string }[];
      return rows.map((row) => row.source);
    },
    revokeToken(tokenId): boolean {
      return (
        raw.prepare(`UPDATE tokens SET revoked = 1 WHERE token_id = ?`).run(tokenId)
          .changes === 1
      );
    },
    transaction(fn) {
      return raw.transaction(fn)();
    },
    tableInfo(table): { name: string }[] {
      if (!/^[a-z_][a-z0-9_]*$/i.test(table)) {
        throw new Error("invalid table name");
      }
      return raw.prepare(`PRAGMA table_info(${table})`).all() as {
        name: string;
      }[];
    },
    schemaObjects() {
      return raw
        .prepare(
          `SELECT type, name, tbl_name, sql FROM sqlite_schema
           ORDER BY type, name`,
        )
        .all() as {
        type: string;
        name: string;
        tbl_name: string;
        sql: string | null;
      }[];
    },
    tableWithoutRowid(table): boolean {
      if (!/^[a-z_][a-z0-9_]*$/i.test(table)) {
        throw new Error("invalid table name");
      }
      const row = raw
        .prepare(`SELECT wr FROM pragma_table_list WHERE name = ?`)
        .get(table) as { wr: number } | undefined;
      return row?.wr === 1;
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
