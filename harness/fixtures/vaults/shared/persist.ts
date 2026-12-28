import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CLOSED_DOMAINS,
  DATA_FILES,
  type Domain,
} from "../../../lib/contract.js";
import {
  deriveAuditKey,
  deriveDomainKey,
  openSealedJson,
  sealJson,
} from "./crypto.js";
import type {
  AuditStore,
  DomainStore,
  MetaStore,
  VaultMutations,
} from "./types.js";

export type { AuditStore };

export type VaultPaths = {
  dataDir: string;
  master: string;
  mutations: VaultMutations;
};

function metaPath(dataDir: string): string {
  return path.join(dataDir, "meta.db");
}

export function ensureLayout(vp: VaultPaths): void {
  mkdirSync(vp.dataDir, { recursive: true });
  for (const domain of CLOSED_DOMAINS) {
    const p = path.join(vp.dataDir, DATA_FILES[domain]);
    if (!existsSync(p)) {
      writeDomain(vp, domain, { events: [] });
    }
  }
  const auditP = path.join(vp.dataDir, DATA_FILES.audit);
  if (!existsSync(auditP)) {
    writeAudit(vp, { entries: [], tip: "GENESIS" });
  }
  if (!existsSync(metaPath(vp.dataDir))) {
    writeMeta(vp, { tokens: [] });
  }
}

function writeBytes(vp: VaultPaths, file: string, key: Buffer, value: unknown): void {
  const p = path.join(vp.dataDir, file);
  if (vp.mutations.plaintextDb) {
    writeFileSync(p, `${JSON.stringify(value, null, 2)}\n`);
    return;
  }
  writeFileSync(p, sealJson(key, value));
}

function readBytes<T>(vp: VaultPaths, file: string, key: Buffer, fallback: T): T {
  const p = path.join(vp.dataDir, file);
  if (!existsSync(p)) return fallback;
  const buf = readFileSync(p);
  if (vp.mutations.plaintextDb) {
    return JSON.parse(buf.toString("utf8")) as T;
  }
  return openSealedJson<T>(key, buf);
}

export function readDomain(vp: VaultPaths, domain: Domain): DomainStore {
  const key = deriveDomainKey(vp.master, domain);
  return readBytes(vp, DATA_FILES[domain], key, { events: [] });
}

export function writeDomain(vp: VaultPaths, domain: Domain, store: DomainStore): void {
  const key = deriveDomainKey(vp.master, domain);
  writeBytes(vp, DATA_FILES[domain], key, store);
}

export function readAudit(vp: VaultPaths): AuditStore {
  const key = deriveAuditKey(vp.master);
  const store = readBytes(vp, DATA_FILES.audit, key, {
    entries: [] as AuditStore["entries"],
    tip: "GENESIS",
  });
  if (!store.tip) {
    const last = store.entries[store.entries.length - 1];
    store.tip = last?.hmac ?? "GENESIS";
  }
  return store;
}

export function writeAudit(vp: VaultPaths, store: AuditStore): void {
  const key = deriveAuditKey(vp.master);
  writeBytes(vp, DATA_FILES.audit, key, store);
}

export function readMeta(vp: VaultPaths): MetaStore {
  const key = deriveDomainKey(vp.master, "meta");
  return readBytes(vp, "meta.db", key, { tokens: [] });
}

export function writeMeta(vp: VaultPaths, store: MetaStore): void {
  const key = deriveDomainKey(vp.master, "meta");
  writeBytes(vp, "meta.db", key, store);
}
