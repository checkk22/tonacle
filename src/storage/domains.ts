import { existsSync } from "node:fs";
import path from "node:path";
import { CLOSED_DOMAINS, DATA_FILES, type Domain } from "../contracts/domain.js";
import type { DomainDb } from "../contracts/domain-db.js";
import type { DomainStoragePort } from "../contracts/ports.js";
import { DomainRecordSchema, type DomainRecord } from "../contracts/records.js";
import {
  applySensitivityFloor,
  SENSITIVITY_FLOOR,
  type Sensitivity,
} from "../contracts/sensitivity.js";
import { openDomainDb } from "./domain-db.js";
import {
  assertDomainSchema,
  precheckExistingSchema,
  schemaIsEmpty,
} from "./schema-check.js";
import {
  openSqlCipher,
  type FrozenWeekKey,
  type FrozenWeekRow,
  type ImportCounts,
  type ImportEntry,
  type MetricStats,
  type SealedSqlCipherDb,
} from "./sqlcipher.js";

export type { ImportEntry };

export type AnyDomainDb = { [D in Domain]: DomainDb<D> }[Domain];

export type DomainStore = DomainStoragePort<Domain> & {
  handle(domain: Domain): AnyDomainDb;
  listDistinctSources(domain: Domain): string[];
  metricStats(
    db: AnyDomainDb,
    metric: string,
    allowed: readonly Sensitivity[],
    notBefore: string,
    notAfter?: string,
    limit?: number,
  ): MetricStats;
  listMetricPoints(
    db: AnyDomainDb,
    metric: string,
    allowed: readonly Sensitivity[],
    notBefore: string,
    notAfter?: string,
  ): { value: number; ts: string }[];
  getFrozenWeek(
    db: AnyDomainDb,
    key: FrozenWeekKey,
  ): { count: number; avg: number } | undefined;
  freezeWeek(db: AnyDomainDb, row: FrozenWeekRow): { count: number; avg: number };
  hasImportKey(
    db: AnyDomainDb,
    source: string,
    metric: string,
    occurred_at: string,
  ): boolean;
  importRecords(
    db: AnyDomainDb,
    records: readonly DomainRecord[],
    onConflict: (index: number) => Error,
    beforeCommit: (counts: ImportCounts) => void,
  ): ImportCounts;
  importRecordsStreaming(
    db: AnyDomainDb,
    produce: (accept: (entry: ImportEntry) => void) => Promise<void>,
    onConflict: (index: number) => Error,
    beforeCommit: (counts: ImportCounts) => void,
  ): Promise<ImportCounts>;
  close(): void;
};

export function openDomainStore(
  dataDir: string,
  keyFor: (domain: Domain) => Uint8Array,
  opts: { readonly?: boolean } = {},
): DomainStore {
  const handles = new Map<Domain, AnyDomainDb>();
  const connections = new Map<object, SealedSqlCipherDb>();

  const opened: SealedSqlCipherDb[] = [];
  try {
    for (const domain of CLOSED_DOMAINS) {
      const file = path.join(dataDir, DATA_FILES[domain]);
      precheckExistingSchema(file, keyFor(domain), assertDomainSchema);
      if (opts.readonly && !existsSync(file)) continue;
      const conn = openSqlCipher(
        file,
        keyFor(domain),
        opts.readonly ? { readonly: true } : {},
      );
      opened.push(conn);
      if (!opts.readonly && schemaIsEmpty(conn)) {
        conn.initializeDomain(SENSITIVITY_FLOOR[domain], () => {
          assertDomainSchema(conn);
        });
      }
      if (!schemaIsEmpty(conn)) assertDomainSchema(conn);
      const handle = Object.freeze(openDomainDb(domain, file)) as AnyDomainDb;
      handles.set(domain, handle);
      connections.set(handle, conn);
    }
  } catch (err) {
    for (const conn of opened) conn.close();
    throw err;
  }

  const connection = (db: object) => {
    const conn = connections.get(db);
    if (!conn) throw new Error("foreign domain handle");
    return conn;
  };
  const handle = (domain: Domain) => {
    const found = handles.get(domain);
    if (!found) throw new Error("unknown domain");
    return found;
  };

  const toEntry = (db: { domain: Domain }, input: DomainRecord): ImportEntry => {
    const { fields, ...record } = DomainRecordSchema.parse(input);
    return {
      row: {
        ...record,
        sensitivity: applySensitivityFloor(db.domain, record.kind, record.sensitivity).value,
        payload_json: JSON.stringify(fields),
        created_at: new Date().toISOString(),
        tombstoned_at: null,
      },
      point: { metric: fields.metric, value: fields.value, ts: fields.ts },
    };
  };

  return {
    handle,
    listDistinctSources(domain) {
      return connection(handle(domain)).listDistinctSources();
    },
    async open(domain) {
      return handle(domain);
    },
    async insertRecord(db, input) {
      const conn = connection(db);
      const { row, point } = toEntry(db, input);
      conn.insertMetricRecord(row, point);
    },
    hasImportKey(db, source, metric, occurred_at) {
      return connection(db).hasImportKey(source, metric, occurred_at);
    },
    importRecords(db, records, onConflict, beforeCommit) {
      return connection(db).importMetricRecords(
        records.map((r) => toEntry(db, r)),
        onConflict,
        beforeCommit,
      );
    },
    importRecordsStreaming(db, produce, onConflict, beforeCommit) {
      return connection(db).importMetricRecordsStreaming(produce, onConflict, beforeCommit);
    },
    listMetricPoints(db, metric, allowed, notBefore, notAfter) {
      return connection(db).listMetricPoints(metric, allowed, notBefore, notAfter);
    },
    getFrozenWeek(db, key) {
      return connection(db).getFrozenWeek(key);
    },
    freezeWeek(db, row) {
      return connection(db).freezeWeek(row);
    },
    async tombstone(db, marker) {
      connection(db).tombstoneRecord(marker);
    },
    metricStats(db, metric, allowed, notBefore, notAfter, limit) {
      return connection(db).metricStats(metric, allowed, notBefore, notAfter, limit);
    },
    close() {
      for (const conn of connections.values()) conn.close();
      connections.clear();
    },
  };
}
