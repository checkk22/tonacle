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
  incompleteVaultMessage,
  precheckExistingSchema,
  schemaIsEmpty,
} from "./schema-check.js";
import {
  openSqlCipher,
  type FrozenStateWeekKey,
  type FrozenStateWeekRow,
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
  listStatePoints(
    db: AnyDomainDb,
    state: string,
    allowed: readonly Sensitivity[],
    notBefore: string,
    notAfter?: string,
  ): { value: string; ts: string; sensitivity: Sensitivity }[];
  hasStateSeries(db: AnyDomainDb, name: string): boolean;
  hasMetricSeries(db: AnyDomainDb, name: string): boolean;
  getFrozenWeek(
    db: AnyDomainDb,
    key: FrozenWeekKey,
  ): { count: number; avg: number } | undefined;
  freezeWeek(db: AnyDomainDb, row: FrozenWeekRow): { count: number; avg: number };
  getFrozenStateWeek(
    db: AnyDomainDb,
    key: FrozenStateWeekKey,
  ): { counts_json: string } | undefined;
  freezeStateWeek(
    db: AnyDomainDb,
    row: FrozenStateWeekRow,
  ): { counts_json: string };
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
  opts: { readonly?: boolean; allowCreate?: boolean } = {},
): DomainStore {
  const handles = new Map<Domain, AnyDomainDb>();
  const connections = new Map<object, SealedSqlCipherDb>();
  const allowCreate = opts.allowCreate === true;

  const opened: SealedSqlCipherDb[] = [];
  try {
    for (const domain of CLOSED_DOMAINS) {
      const file = path.join(dataDir, DATA_FILES[domain]);
      precheckExistingSchema(file, keyFor(domain), assertDomainSchema);
      if (opts.readonly && !existsSync(file)) continue;
      if (!opts.readonly && !allowCreate && !existsSync(file)) {
        throw new Error(incompleteVaultMessage(dataDir, [DATA_FILES[domain]]));
      }
      const conn = openSqlCipher(
        file,
        keyFor(domain),
        opts.readonly ? { readonly: true } : {},
      );
      opened.push(conn);
      if (!opts.readonly && schemaIsEmpty(conn)) {
        if (!allowCreate) {
          throw new Error(incompleteVaultMessage(dataDir, [DATA_FILES[domain]]));
        }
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
    const parsed = DomainRecordSchema.parse(input);
    const sensitivity = applySensitivityFloor(
      db.domain,
      parsed.kind,
      parsed.sensitivity,
    ).value;
    const row = {
      id: parsed.id,
      kind: parsed.kind,
      sensitivity,
      source: parsed.source,
      occurred_at: parsed.occurred_at,
      payload_json: JSON.stringify(parsed.fields),
      created_at: new Date().toISOString(),
      tombstoned_at: null,
    };
    if (parsed.kind === "metric") {
      return {
        row,
        point: {
          series: "metric",
          metric: parsed.fields.metric,
          value: parsed.fields.value,
          ts: parsed.fields.ts,
        },
      };
    }
    return {
      row,
      point: {
        series: "state",
        metric: parsed.fields.state,
        value: parsed.fields.value,
        ts: parsed.fields.ts,
      },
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
      if (point.series === "metric") {
        conn.insertMetricRecord(row, {
          metric: point.metric,
          value: point.value,
          ts: point.ts,
        });
        return;
      }
      conn.insertStateRecord(row, {
        state: point.metric,
        value: point.value,
        ts: point.ts,
      });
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
    listStatePoints(db, state, allowed, notBefore, notAfter) {
      return connection(db)
        .listStatePoints(state, allowed, notBefore, notAfter)
        .map((p) => ({
          value: p.value,
          ts: p.ts,
          sensitivity: p.sensitivity as Sensitivity,
        }));
    },
    hasStateSeries(db, name) {
      return connection(db).hasStateSeries(name);
    },
    hasMetricSeries(db, name) {
      return connection(db).hasMetricSeries(name);
    },
    getFrozenWeek(db, key) {
      return connection(db).getFrozenWeek(key);
    },
    freezeWeek(db, row) {
      return connection(db).freezeWeek(row);
    },
    getFrozenStateWeek(db, key) {
      return connection(db).getFrozenStateWeek(key);
    },
    freezeStateWeek(db, row) {
      return connection(db).freezeStateWeek(row);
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
