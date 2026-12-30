import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { DATA_FILES } from "./contract.js";
import { probeOutcome } from "./outcome.js";

const require = createRequire(import.meta.url);

/** Drop a stale ready-file before relaunching serve on the same workspace. */
export function clearReadyFile(readyFile: string): void {
  if (existsSync(readyFile)) unlinkSync(readyFile);
}

export function dbPath(dataDir: string, name: keyof typeof DATA_FILES): string {
  return path.join(dataDir, DATA_FILES[name]);
}

export function readDbBytes(dataDir: string, name: keyof typeof DATA_FILES): Buffer {
  const p = dbPath(dataDir, name);
  if (!existsSync(p)) {
    throw new Error(`missing database file: ${p}`);
  }
  return readFileSync(p);
}

export function dbByteLength(dataDir: string, name: keyof typeof DATA_FILES): number {
  const p = dbPath(dataDir, name);
  if (!existsSync(p)) return 0;
  return statSync(p).size;
}

export function hasSqliteHeader(bytes: Buffer): boolean {
  const header = Buffer.from("SQLite format 3\0");
  return bytes.subarray(0, header.length).equals(header);
}

/**
 * Attempt to open with Node's built-in sqlite (no key). Must fail for encrypted DBs.
 */
export function openWithPlainSqlite(filePath: string): { ok: true } | { ok: false; error: string } {
  // node:sqlite is available on Node 22+
  const { DatabaseSync } = require("node:sqlite") as {
    DatabaseSync: new (path: string) => {
      prepare: (sql: string) => { all: () => unknown };
      close: () => void;
    };
  };
  const opened = probeOutcome(() => new DatabaseSync(filePath));
  if (!opened.ok) return opened;
  const probed = probeOutcome(() => opened.value.prepare("SELECT 1").all());
  probeOutcome(() => opened.value.close());
  return probed.ok ? { ok: true } : probed;
}

export type AuditRow = {
  id: number;
  decision: string;
  chain_hmac: string;
  payload_json: string;
};

/**
 * Read audit rows via admin CLI when possible; also allow raw SQL only if DB opens
 * (it must NOT open without key — scenarios assert that). For structured assertions
 * after a successful verify-audit path, scenarios use CLI JSON output.
 * This helper tries plain open and throws if it succeeds (encryption regression).
 */
export function assertCannotOpenPlain(dataDir: string, name: keyof typeof DATA_FILES): void {
  const p = dbPath(dataDir, name);
  const opened = openWithPlainSqlite(p);
  if (opened.ok) {
    throw new Error(`${name} opened with plain SQLite — encryption invariant broken`);
  }
}

export function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) break;
    for (const ent of readdirSync(cur)) {
      const full = path.join(cur, ent);
      const st = statSync(full);
      if (st.isDirectory()) stack.push(full);
      else out.push(full);
    }
  }
  return out;
}

export function fileContainsAscii(filePath: string, needle: string): boolean {
  const buf = readFileSync(filePath);
  return buf.includes(Buffer.from(needle, "utf8"));
}

/** Every regular file under `dataDir` must be free of each raw token. */
export function assertNoRawTokensOnDisk(dataDir: string, tokens: readonly string[]): void {
  for (const file of walkFiles(dataDir)) {
    for (const token of tokens) assertFileLacksAscii(file, token);
  }
}

function assertFileLacksAscii(filePath: string, needle: string): void {
  if (fileContainsAscii(filePath, needle)) {
    throw new Error(`${filePath} contains forbidden ASCII needle`);
  }
}
