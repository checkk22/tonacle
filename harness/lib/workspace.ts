import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TEST_MASTER_PASSPHRASE } from "./contract.js";

export type HarnessWorkspace = {
  root: string;
  dataDir: string;
  masterKeyFile: string;
  readyFile: string;
  cleanup: () => void;
};

export function createWorkspace(): HarnessWorkspace {
  const root = mkdtempSync(path.join(tmpdir(), "tonacle-harness-"));
  const dataDir = path.join(root, "data");
  const masterKeyFile = path.join(root, "master.key");
  const readyFile = path.join(root, "ready.json");
  writeFileSync(masterKeyFile, `${TEST_MASTER_PASSPHRASE}\n`, { mode: 0o600 });
  chmodSync(masterKeyFile, 0o600);
  // data dir created by server; keep parent ready
  writeFileSync(path.join(root, ".keep"), "");
  return {
    root,
    dataDir,
    masterKeyFile,
    readyFile,
    cleanup: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Create an empty data-dir (admin must refuse; only serve initializes). */
export function ensureEmptyDataDir(ws: HarnessWorkspace): void {
  mkdirSync(ws.dataDir, { recursive: true, mode: 0o700 });
  chmodSync(ws.dataDir, 0o700);
}

/** Place a non-vault file in the data-dir without creating vault DBs. */
export function seedUnrelatedDataFile(ws: HarnessWorkspace, name = "notes.txt"): void {
  ensureEmptyDataDir(ws);
  writeFileSync(path.join(ws.dataDir, name), "not a vault\n", { mode: 0o600 });
}

const VAULT_DB_NAMES = new Set([
  "control.db",
  "audit.db",
  "health.db",
  "finance.db",
  "home.db",
  "docs.db",
  "meta.db",
]);

/** Fail if any product/fixture vault database appeared under data-dir. */
export function assertNoVaultDatabases(dataDir: string): void {
  if (!existsSync(dataDir)) return;
  for (const name of readdirSync(dataDir)) {
    if (VAULT_DB_NAMES.has(name)) {
      throw new Error(`unexpected vault database ${name} under ${dataDir}`);
    }
  }
}
