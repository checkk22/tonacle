import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  applyAuditMigration,
  applyControlMigration,
  applyDomainMigration,
} from "./migrate.js";
import { openSqlCipher, type SealedSqlCipherDb } from "./sqlcipher.js";

export const VAULT_SCHEMA_MISMATCH =
  "vault schema mismatch; recreate the data directory";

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
    return db.schemaObjects();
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

/** Domain file: full user schema, plus frozen_weeks WITHOUT ROWID. */
export function assertDomainSchema(db: SealedSqlCipherDb): void {
  domainExpected ??= dumpMigrated((conn) => {
    applyDomainMigration(conn);
    conn.installSensitivityFloor({ metric: "secret" });
  });
  if (!sameCatalog(db.schemaObjects(), domainExpected)) refuse();
  if (!db.tableWithoutRowid("frozen_weeks")) refuse();
  const names = new Set(db.schemaObjects().map((o) => o.name));
  for (const required of [
    "frozen_weeks",
    "frozen_weeks_no_update",
    "frozen_weeks_no_delete",
    "frozen_weeks_no_replace",
  ]) {
    if (!names.has(required)) refuse();
  }
}

export function assertAuditSchema(db: SealedSqlCipherDb): void {
  auditExpected ??= dumpMigrated(applyAuditMigration);
  if (!sameCatalog(db.schemaObjects(), auditExpected)) refuse();
  const names = new Set(db.schemaObjects().map((o) => o.name));
  for (const required of [
    "audit_entries",
    "audit_entries_no_update",
    "audit_entries_no_delete",
    "audit_entries_no_replace",
  ]) {
    if (!names.has(required)) refuse();
  }
}

export function assertControlSchema(db: SealedSqlCipherDb): void {
  controlExpected ??= dumpMigrated(applyControlMigration);
  if (!sameCatalog(db.schemaObjects(), controlExpected)) refuse();
}
