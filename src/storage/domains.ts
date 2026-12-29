import path from "node:path";
import { CLOSED_DOMAINS, DATA_FILES, type Domain } from "../contracts/domain.js";
import type { DomainDb } from "../contracts/domain-db.js";
import type { DomainStoragePort } from "../contracts/ports.js";
import { DomainRecordSchema } from "../contracts/records.js";
import {
  applySensitivityFloor,
  SENSITIVITY_FLOOR,
  type Sensitivity,
} from "../contracts/sensitivity.js";
import { openDomainDb } from "./domain-db.js";
import { applyDomainMigration } from "./migrate.js";
import { openSqlCipher, type MetricStats, type SealedSqlCipherDb } from "./sqlcipher.js";

export type AnyDomainDb = { [D in Domain]: DomainDb<D> }[Domain];

export type DomainStore = DomainStoragePort<Domain> & {
  handle(domain: Domain): AnyDomainDb;
  metricStats(
    db: AnyDomainDb,
    metric: string,
    allowed: readonly Sensitivity[],
    limit?: number,
  ): MetricStats;
  findLiveMetricValue(
    db: AnyDomainDb,
    source: string,
    metric: string,
    occurredAt: string,
  ): number | undefined;
  listLiveMetricPoints(
    db: AnyDomainDb,
    metric: string,
    allowed: readonly Sensitivity[],
  ): { value: number; ts: string }[];
  importMetricBatch(
    db: AnyDomainDb,
    source: string,
    sensitivity: Sensitivity,
    rows: readonly {
      id: string;
      occurred_at: string;
      metric: string;
      value: number;
      created_at: string;
      line: number;
    }[],
  ): { imported: number; skipped: number };
  close(): void;
};

export function openDomainStore(
  dataDir: string,
  keyFor: (domain: Domain) => Uint8Array,
): DomainStore {
  const handles = new Map<Domain, AnyDomainDb>();
  const connections = new Map<object, SealedSqlCipherDb>();

  for (const domain of CLOSED_DOMAINS) {
    const file = path.join(dataDir, DATA_FILES[domain]);
    const conn = openSqlCipher(file, keyFor(domain));
    applyDomainMigration(conn);
    conn.installSensitivityFloor(SENSITIVITY_FLOOR[domain]);
    const handle = Object.freeze(openDomainDb(domain, file)) as AnyDomainDb;
    handles.set(domain, handle);
    connections.set(handle, conn);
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

  return {
    handle,
    async open(domain) {
      return handle(domain);
    },
    async insertRecord(db, input) {
      const conn = connection(db);
      const { fields, ...record } = DomainRecordSchema.parse(input);
      conn.insertMetricRecord(
        {
          ...record,
          sensitivity: applySensitivityFloor(db.domain, record.kind, record.sensitivity).value,
          payload_json: JSON.stringify(fields),
          created_at: new Date().toISOString(),
          tombstoned_at: null,
        },
        { metric: fields.metric, value: fields.value, ts: fields.ts },
      );
    },
    async tombstone(db, marker) {
      connection(db).tombstoneRecord(marker);
    },
    metricStats(db, metric, allowed, limit) {
      return connection(db).metricStats(metric, allowed, limit);
    },
    findLiveMetricValue(db, source, metric, occurredAt) {
      return connection(db).findLiveMetricValue(source, metric, occurredAt);
    },
    listLiveMetricPoints(db, metric, allowed) {
      return connection(db).listLiveMetricPoints(metric, allowed);
    },
    importMetricBatch(db, source, sensitivity, rows) {
      return connection(db).importMetricBatch(
        source,
        applySensitivityFloor(db.domain, "metric", sensitivity).value,
        rows,
      );
    },
    close() {
      for (const conn of connections.values()) conn.close();
      connections.clear();
    },
  };
}
