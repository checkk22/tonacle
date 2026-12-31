import { existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLOSED_DOMAINS, DATA_FILES } from "../contracts/domain.js";
import { CONTROL_DB_FILE } from "../contracts/keys.js";
import {
  applyAuditMigration,
  applyControlMigration,
} from "./migrate.js";
import { openSqlCipher, type SealedSqlCipherDb } from "./sqlcipher.js";

/** All six on-disk databases a complete vault must hold. */
export const REQUIRED_VAULT_FILES: readonly string[] = [
  ...CLOSED_DOMAINS.map((d) => DATA_FILES[d]),
  DATA_FILES.audit,
  CONTROL_DB_FILE,
];

export const DATA_DIR_PATH_CONTROL_CHAR =
  "data dir path contains a control character";

export const DATA_DIR_NOT_EMPTY_FOR_CREATE =
  "data dir is not empty; create a vault only in an absent or empty directory";

/** Shell-single-quote a path for suggested CLI commands (no control chars). */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function assertDataDirPathSafe(dataDir: string): void {
  for (let i = 0; i < dataDir.length; i++) {
    const code = dataDir.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new Error(DATA_DIR_PATH_CONTROL_CHAR);
    }
  }
}

/**
 * Present = regular file with size > 0 (empty stubs count as missing).
 * Uses lstat: symlinks are refused even when the target is a valid DB.
 */
export function vaultFilePresent(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const st = lstatSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

export function missingVaultFiles(dataDir: string): string[] {
  return REQUIRED_VAULT_FILES.filter(
    (name) => !vaultFilePresent(path.join(dataDir, name)),
  );
}

export function incompleteVaultMessage(dataDir: string, missing: readonly string[]): string {
  return `incomplete vault in ${shellSingleQuote(dataDir)}; missing: ${missing.join(", ")}`;
}

export const AUDIT_ANCHOR_MISMATCH = [
  "The audit log is missing or was rolled back.",
  "Domain data is intact.",
  "To start a new audit chain and acknowledge the loss of prior audit history, run:",
  "tonacle admin reset-audit --acknowledge-loss --data-dir <dir> --master-key-file <key>",
].join(" ");

export const DATA_DIR_NOT_FOUND = "data dir not found";

export const DATA_DIR_NOT_A_DIRECTORY = "data dir is not a directory";

/** Open refuses when a middle audit link was altered without recomputing HMACs. */
export const AUDIT_CHAIN_NOT_AUTHENTIC = "audit chain is not authentic";

/**
 * Full refuse message for an inauthentic audit chain. Keeps
 * {@link AUDIT_CHAIN_NOT_AUTHENTIC} as a stable prefix, names the first broken
 * index when known, insists on copying the data directory before any action,
 * then lists recovery options in order: cold backup, else declared
 * `reset-audit` (archives the broken journal; domain DBs are left untouched).
 */
export function auditChainNotAuthenticMessage(
  dataDir: string,
  firstBrokenIndex?: number | null,
): string {
  const indexPart =
    typeof firstBrokenIndex === "number"
      ? ` (first broken index: ${firstBrokenIndex})`
      : "";
  return [
    `${AUDIT_CHAIN_NOT_AUTHENTIC}${indexPart}.`,
    "Copy the data directory before any recovery action.",
    "Restore a cold backup of the data directory.",
    "If none is available, run:",
    `tonacle admin reset-audit --acknowledge-loss --data-dir ${shellSingleQuote(dataDir)} --master-key-file <key>.`,
    "That command archives the broken audit journal as audit.db.broken-<timestamp> and starts a new chain; domain data is preserved.",
  ].join(" ");
}

/** Admin/import refuse an existing empty (or non-vault) data-dir; only serve creates. */
export function vaultNotInitializedMessage(dataDir: string): string {
  const q = shellSingleQuote(dataDir);
  return `no vault in ${q}; create one with tonacle serve --data-dir ${q}`;
}

export const VAULT_SCHEMA_MISMATCH = [
  "vault schema mismatch; recreate the data directory.",
  "Recreating the data directory erases all data stored in that folder.",
  "Reimport afterwards with: tonacle admin import-csv --data-dir <dir> --master-key-file <key> --domain <domain> --source <source> --sensitivity <level> --file <csv>",
  "or tonacle admin import-apple-health --data-dir <dir> --master-key-file <key> <export.xml|export.zip>; see README.md.",
].join(" ");

export type SchemaObject = {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
};

const EXPECTED_KEY = Buffer.alloc(32, 1);

let domainExpected: SchemaObject[] | undefined;
let auditExpected: SchemaObject[] | undefined;
let controlExpected: SchemaObject[] | undefined;

function dumpMigrated(
  apply: (db: SealedSqlCipherDb) => void,
): SchemaObject[] {
  const dir = mkdtempSync(path.join(tmpdir(), "tonacle-schema-"));
  const file = path.join(dir, "expected.db");
  const db = openSqlCipher(file, EXPECTED_KEY);
  try {
    apply(db);
    return userSchemaObjects(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function sameCatalog(actual: SchemaObject[], expected: SchemaObject[]): boolean {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function refuse(): never {
  throw new Error(VAULT_SCHEMA_MISMATCH);
}

const STAT_SQL: Readonly<Record<string, string>> = {
  sqlite_stat1: "CREATE TABLE sqlite_stat1(tbl,idx,stat)",
  sqlite_stat2: "CREATE TABLE sqlite_stat2(tbl,idx,sampleno,sample)",
  sqlite_stat3: "CREATE TABLE sqlite_stat3(tbl,idx,neq,nlt,ndlt,sample)",
  sqlite_stat4: "CREATE TABLE sqlite_stat4(tbl,idx,neq,nlt,ndlt,sample)",
};

const SQLITE_SEQUENCE_SQL = "CREATE TABLE sqlite_sequence(name,seq)";

/** Drop only well-formed SQLite internals. Anything else stays in the catalog. */
export function userSchemaObjects(db: SealedSqlCipherDb): SchemaObject[] {
  const kept: SchemaObject[] = [];
  for (const object of db.schemaObjects()) {
    if (object.name === "sqlite_sequence") {
      if (object.type !== "table" || object.sql !== SQLITE_SEQUENCE_SQL) refuse();
      continue;
    }
    if (object.name.startsWith("sqlite_stat")) {
      if (object.type !== "table" || STAT_SQL[object.name] !== object.sql) refuse();
      continue;
    }
    if (object.name.startsWith("sqlite_autoindex_")) {
      if (object.type !== "index" || object.sql !== null) refuse();
      continue;
    }
    if (object.name.startsWith("sqlite_")) refuse();
    kept.push(object);
  }
  return kept;
}

export function schemaIsEmpty(db: SealedSqlCipherDb): boolean {
  return userSchemaObjects(db).length === 0;
}

/**
 * Existing non-empty file: compare the on-disk catalog before any write.
 * Readonly open does not chmod. Empty or missing files are left for migration.
 */
export function precheckExistingSchema(
  file: string,
  key: Buffer | Uint8Array,
  assertSchema: (db: SealedSqlCipherDb) => void,
): void {
  if (!existsSync(file)) return;
  const db = openSqlCipher(file, key, { readonly: true });
  try {
    if (schemaIsEmpty(db)) return;
    assertSchema(db);
  } finally {
    db.close();
  }
}

/** Domain file: full user schema, plus frozen_weeks WITHOUT ROWID. */
export function assertDomainSchema(db: SealedSqlCipherDb): void {
  domainExpected ??= dumpMigrated((conn) => {
    conn.initializeDomain({ metric: "secret", state: "secret" }, () => undefined);
  });
  if (!sameCatalog(userSchemaObjects(db), domainExpected)) refuse();
  if (!db.tableWithoutRowid("frozen_weeks")) refuse();
  if (!db.tableWithoutRowid("frozen_state_weeks")) refuse();
  const names = new Set(userSchemaObjects(db).map((o) => o.name));
  for (const required of [
    "frozen_weeks",
    "frozen_weeks_no_update",
    "frozen_weeks_no_delete",
    "frozen_weeks_no_replace",
    "frozen_state_weeks",
    "frozen_state_weeks_no_update",
    "frozen_state_weeks_no_delete",
    "frozen_state_weeks_no_replace",
    "state_points",
    "state_series",
    "derived_daily_points",
    "derived_daily_points_no_delete",
    "derived_daily_points_no_replace",
  ]) {
    if (!names.has(required)) refuse();
  }
}

export function assertAuditSchema(db: SealedSqlCipherDb): void {
  auditExpected ??= dumpMigrated(applyAuditMigration);
  if (!sameCatalog(userSchemaObjects(db), auditExpected)) refuse();
  const names = new Set(userSchemaObjects(db).map((o) => o.name));
  for (const required of [
    "audit_entries",
    "audit_entries_no_update",
    "audit_entries_no_delete",
    "audit_entries_no_replace",
  ]) {
    if (!names.has(required)) refuse();
  }
}

const AUDIT_TRIGGERS = [
  "audit_entries_no_update",
  "audit_entries_no_delete",
  "audit_entries_no_replace",
] as const;

/**
 * verify-audit may open a log whose append-only triggers were dropped.
 * Every other difference, including an added trigger or view, is refused.
 */
export function assertAuditSchemaForChainVerify(db: SealedSqlCipherDb): void {
  auditExpected ??= dumpMigrated(applyAuditMigration);
  const actual = userSchemaObjects(db);
  const present = new Set(actual.map((object) => object.name));
  const optional = new Set<string>(AUDIT_TRIGGERS);
  const expected = auditExpected.filter(
    (object) => !(optional.has(object.name) && !present.has(object.name)),
  );
  if (!sameCatalog(actual, expected)) refuse();
}

export function assertControlSchema(db: SealedSqlCipherDb): void {
  controlExpected ??= dumpMigrated(applyControlMigration);
  if (!sameCatalog(userSchemaObjects(db), controlExpected)) refuse();
  const names = new Set(userSchemaObjects(db).map((o) => o.name));
  if (
    !names.has("tokens") ||
    !names.has("tokens_no_unrevoke") ||
    !names.has("tokens_issued_at_immutable") ||
    !names.has("audit_anchor")
  ) {
    refuse();
  }
}
