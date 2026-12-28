import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    },
  };
}
