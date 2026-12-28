import { hkdfSync } from "node:crypto";
import Database from "better-sqlite3-multiple-ciphers";
import { HKDF, SQLCIPHER } from "../contracts/keys.js";

export type SqlDb = Database.Database;

const ATTACH_RE = /^\s*ATTACH\b/i;

export function sqlcipherKeyPragma(key: Buffer | Uint8Array): string {
  const buf = Buffer.isBuffer(key) ? key : Buffer.from(key);
  return `key="x'${buf.toString("hex")}'"`;
}

function assertNoAttach(sql: string): void {
  for (const stmt of sql.split(";")) {
    if (ATTACH_RE.test(stmt)) {
      throw new Error("ATTACH is disabled for tonacle SQLCipher databases");
    }
  }
}

/**
 * Open a SQLCipher DB: cipher pragma first, then key.
 * ATTACH is refused by statement guard (no cross-domain attach).
 */
export function openSqlCipher(
  filePath: string,
  key: Buffer | Uint8Array,
  opts: { readonly?: boolean } = {},
): SqlDb {
  const db = new Database(filePath, {
    readonly: opts.readonly ?? false,
    fileMustExist: Boolean(opts.readonly),
  });
  db.pragma(`cipher='${SQLCIPHER.cipher}'`);
  db.pragma(sqlcipherKeyPragma(key));
  db.pragma("trusted_schema=OFF");

  const rawExec = db.exec.bind(db);
  const rawPrepare = db.prepare.bind(db);
  db.exec = ((sql: string) => {
    assertNoAttach(sql);
    return rawExec(sql);
  }) as typeof db.exec;
  db.prepare = ((sql: string) => {
    assertNoAttach(sql);
    return rawPrepare(sql);
  }) as typeof db.prepare;

  return db;
}

export function deriveDomainKey(
  master: string | Uint8Array,
  domain: string,
): Buffer {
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
