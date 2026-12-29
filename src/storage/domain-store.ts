import path from "node:path";
import { DATA_FILES, type Domain } from "../contracts/domain.js";
import type { DomainDb } from "../contracts/domain-db.js";
import type { DomainRecord, Tombstone } from "../contracts/records.js";
import type { DomainStoragePort } from "../contracts/ports.js";
import {
  applySensitivityFloor,
  SENSITIVITY_FLOOR,
  type FlooredSensitivity,
} from "../contracts/sensitivity.js";
import { openDomainDb } from "./domain-db.js";
import { applyDomainMigration } from "./migrate.js";
import {
  deriveDomainKey,
  openSqlCipher,
  type SealedSqlCipherDb,
} from "./sqlcipher.js";

type OpenDomain = {
  handle: DomainDb<Domain>;
  db: SealedSqlCipherDb;
};

export type DomainStore = {
  open<D extends Domain>(domain: D): DomainDb<D>;
  dbFor(handle: DomainDb<Domain>): SealedSqlCipherDb;
  closeAll(): void;
};

const DOMAINS: Domain[] = ["health", "finance", "home", "docs"];

export function openDomainStore(
  dataDir: string,
  master: Uint8Array,
): DomainStore {
  const open = new Map<Domain, OpenDomain>();

  for (const domain of DOMAINS) {
    const filePath = path.join(dataDir, DATA_FILES[domain]);
    const db = openSqlCipher(filePath, deriveDomainKey(master, domain));
    applyDomainMigration(db);
    db.setSensitivityFloor("metric", SENSITIVITY_FLOOR[domain].metric);
    const handle = openDomainDb(domain, filePath);
    open.set(domain, { handle, db });
  }

  return {
    open<D extends Domain>(domain: D): DomainDb<D> {
      const entry = open.get(domain);
      if (!entry) throw new Error(`unknown domain ${domain}`);
      return entry.handle as DomainDb<D>;
    },
    dbFor(handle: DomainDb<Domain>): SealedSqlCipherDb {
      const entry = open.get(handle.domain);
      if (!entry || entry.handle !== handle) {
        throw new Error("unknown domain handle");
      }
      return entry.db;
    },
    closeAll(): void {
      for (const entry of open.values()) entry.db.close();
      open.clear();
    },
  };
}

export function createDomainStorage(
  store: DomainStore,
): DomainStoragePort<Domain> {
  return {
    async open(domain) {
      return store.open(domain);
    },
    async insertRecord(db, record: DomainRecord): Promise<void> {
      const sealed = store.dbFor(db);
      const floored = applySensitivityFloor(
        db.domain,
        "metric",
        record.sensitivity,
      );
      insertMetricRecord(sealed, record, floored);
    },
    async tombstone(db, marker: Tombstone): Promise<void> {
      void db;
      void marker;
      throw new Error("tombstone not used in T1 aggregate_only path");
    },
  };
}

export function insertMetricRecord(
  sealed: SealedSqlCipherDb,
  record: DomainRecord,
  floored: FlooredSensitivity,
): void {
  const created_at = new Date().toISOString();
  sealed.insertRecord({
    id: record.id,
    kind: record.kind,
    sensitivity: floored.value,
    source: record.source,
    occurred_at: record.occurred_at,
    payload_json: JSON.stringify(record.fields),
    created_at,
    tombstoned_at: null,
  });
  sealed.insertMetricPoint({
    record_id: record.id,
    metric: record.fields.metric,
    value: record.fields.value,
    ts: record.fields.ts,
  });
}
