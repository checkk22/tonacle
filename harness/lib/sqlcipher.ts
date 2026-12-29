import Database from "better-sqlite3-multiple-ciphers";
import { CRYPTO } from "./contract.js";
import { probeOutcome } from "./outcome.js";

export type SqlDb = Database.Database;

export function sqlcipherKeyPragma(key: Buffer): string {
  return `key="x'${key.toString("hex")}'"`;
}

export function openSqlCipher(
  filePath: string,
  key: Buffer,
  opts: { readonly?: boolean } = {},
): SqlDb {
  const db = new Database(filePath, {
    readonly: opts.readonly ?? false,
    fileMustExist: Boolean(opts.readonly),
  });
  db.pragma(`cipher='${CRYPTO.cipher}'`);
  db.pragma(sqlcipherKeyPragma(key));
  db.pragma("busy_timeout = 5000");
  return db;
}

export function tryOpenSqlCipher(
  filePath: string,
  key: Buffer,
): { ok: true; db: SqlDb } | { ok: false; error: string } {
  const opened = probeOutcome(() => {
    const db = openSqlCipher(filePath, key, { readonly: true });
    db.prepare("SELECT 1 AS ok").get();
    return db;
  });
  return opened.ok ? { ok: true, db: opened.value } : opened;
}
