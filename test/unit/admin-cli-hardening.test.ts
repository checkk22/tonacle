/** CLI refusals: missing data-dir before lock; flock must not depend on PATH. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runTonacle } from "../../harness/lib/cli.js";
import { CONTROL_DB_FILE } from "../../src/contracts/keys.js";
import {
  DATA_DIR_NOT_A_DIRECTORY,
  DATA_DIR_NOT_FOUND,
  DATA_DIR_PATH_CONTROL_CHAR,
  incompleteVaultMessage,
  vaultNotInitializedMessage,
} from "../../src/storage/schema-check.js";
import {
  FLOCK_BINARIES,
  resolveFlockBinary,
  SERVE_LOCK_UNAVAILABLE,
} from "../../src/vault/serve-lock.js";
import { openVault } from "../../src/vault/vault.js";

const MASTER = Buffer.from("unit-test-master");

describe("admin CLI hardening", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function workspace(): { root: string; dataDir: string; masterKeyFile: string } {
    process.env["TONACLE_BIN"] = "dist/src/cli.js";
    const root = mkdtempSync(path.join(tmpdir(), "tonacle-admin-hard-"));
    dirs.push(root);
    const masterKeyFile = path.join(root, "master.key");
    writeFileSync(masterKeyFile, "unit-test-master\n", { mode: 0o600 });
    chmodSync(masterKeyFile, 0o600);
    return { root, dataDir: path.join(root, "data"), masterKeyFile };
  }

  it("reset-audit on a missing data-dir is refused before any lock or mkdir", async () => {
    const { dataDir, masterKeyFile } = workspace();
    expect(existsSync(dataDir)).toBe(false);
    const reset = await runTonacle([
      "admin",
      "reset-audit",
      "--acknowledge-loss",
      "--data-dir",
      dataDir,
      "--master-key-file",
      masterKeyFile,
    ]);
    expect(reset.code).not.toBe(0);
    expect(reset.stderr).toContain(DATA_DIR_NOT_FOUND);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("mint-mcp-token on a missing data-dir does not initialize a vault", async () => {
    const { root, dataDir, masterKeyFile } = workspace();
    const policyFile = path.join(root, "policy.json");
    writeFileSync(policyFile, "{}", { mode: 0o600 });
    const minted = await runTonacle([
      "admin",
      "mint-mcp-token",
      "--data-dir",
      dataDir,
      "--master-key-file",
      masterKeyFile,
      "--policy-file",
      policyFile,
    ]);
    expect(minted.code).not.toBe(0);
    expect(minted.stderr).toContain(DATA_DIR_NOT_FOUND);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("import-apple-health refuses --source", async () => {
    const { root, dataDir, masterKeyFile } = workspace();
    const vault = openVault(dataDir, MASTER);
    vault.close();
    const file = path.join(root, "export.xml");
    writeFileSync(
      file,
      `<?xml version="1.0"?>\n<HealthData locale="en_US">\n  <ExportDate value="2024-11-06 12:00:00 +0000"/>\n</HealthData>\n`,
    );
    const refused = await runTonacle([
      "admin",
      "import-apple-health",
      "--data-dir",
      dataDir,
      "--master-key-file",
      masterKeyFile,
      "--source",
      "montre",
      file,
    ]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("import-apple-health does not accept --source");
  });

  it("flock resolves from fixed absolute paths, never PATH", () => {
    expect(FLOCK_BINARIES).toEqual(["/usr/bin/flock", "/bin/flock"]);
    expect(resolveFlockBinary()).toBeDefined();
    expect(resolveFlockBinary([])).toBeUndefined();
  });

  it("serve acquires the flock with an empty PATH (no env dependency)", async () => {
    const { dataDir, masterKeyFile, root } = workspace();
    const readyFile = path.join(root, "ready.json");
    const serve = await runTonacle(
      [
        "serve",
        "--data-dir",
        dataDir,
        "--master-key-file",
        masterKeyFile,
        "--http-port",
        "0",
        "--ready-file",
        readyFile,
      ],
      { envReplace: { PATH: "" }, timeoutMs: 3_000 },
    ).catch((err: unknown) => err);
    // serve stays up after ready — timeout is expected; ready file proves flock worked.
    expect(existsSync(readyFile)).toBe(true);
    expect(existsSync(dataDir)).toBe(true);
    expect(serve).toBeInstanceOf(Error);
  });

  it("serve refuses --http-bind 0.0.0.0 without --container-bind-any", async () => {
    const { dataDir, masterKeyFile } = workspace();
    const serve = await runTonacle(
      [
        "serve",
        "--data-dir",
        dataDir,
        "--master-key-file",
        masterKeyFile,
        "--http-bind",
        "0.0.0.0",
        "--http-port",
        "0",
        "--public-port",
        "28787",
      ],
      { timeoutMs: 8_000 },
    );
    expect(serve.code).not.toBe(0);
    expect(serve.stderr).toMatch(/container-bind-any/);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("serve refuses --http-bind 0.0.0.0 --container-bind-any outside a container", async () => {
    const { dataDir, masterKeyFile } = workspace();
    const serve = await runTonacle(
      [
        "serve",
        "--data-dir",
        dataDir,
        "--master-key-file",
        masterKeyFile,
        "--http-bind",
        "0.0.0.0",
        "--http-port",
        "0",
        "--public-port",
        "28787",
        "--container-bind-any",
      ],
      { timeoutMs: 8_000 },
    );
    expect(serve.code).not.toBe(0);
    expect(serve.stderr).toMatch(/outside a container|container-bind-any/);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("serve refuses --http-bind 0.0.0.0 even when TONACLE_IN_CONTAINER=1 on the host", async () => {
    const { dataDir, masterKeyFile } = workspace();
    const serve = await runTonacle(
      [
        "serve",
        "--data-dir",
        dataDir,
        "--master-key-file",
        masterKeyFile,
        "--http-bind",
        "0.0.0.0",
        "--http-port",
        "0",
        "--public-port",
        "28787",
        "--container-bind-any",
      ],
      { timeoutMs: 8_000, env: { ...process.env, TONACLE_IN_CONTAINER: "1" } },
    );
    expect(serve.code).not.toBe(0);
    expect(serve.stderr).toMatch(/outside a container|container-bind-any/);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("serve refuses --http-bind :: even with --container-bind-any", async () => {
    const { dataDir, masterKeyFile } = workspace();
    const serve = await runTonacle(
      [
        "serve",
        "--data-dir",
        dataDir,
        "--master-key-file",
        masterKeyFile,
        "--http-bind",
        "::",
        "--http-port",
        "0",
        "--public-port",
        "28787",
        "--container-bind-any",
      ],
      { timeoutMs: 8_000 },
    );
    expect(serve.code).not.toBe(0);
    expect(serve.stderr).toMatch(/::/);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("reset-audit succeeds with an empty PATH (no env dependency)", async () => {
    const { dataDir, masterKeyFile } = workspace();
    const vault = openVault(dataDir, MASTER);
    vault.close();
    const reset = await runTonacle(
      [
        "admin",
        "reset-audit",
        "--acknowledge-loss",
        "--data-dir",
        dataDir,
        "--master-key-file",
        masterKeyFile,
      ],
      { envReplace: { PATH: "" } },
    );
    expect(reset.code).toBe(0);
  });

  it("reset-audit on an existing empty data-dir does not initialize a vault", async () => {
    const { dataDir, masterKeyFile } = workspace();
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const reset = await runTonacle([
      "admin",
      "reset-audit",
      "--acknowledge-loss",
      "--data-dir",
      dataDir,
      "--master-key-file",
      masterKeyFile,
    ]);
    expect(reset.code).not.toBe(0);
    expect(reset.stderr).toContain(vaultNotInitializedMessage(dataDir));
    expect(reset.stderr).toContain("tonacle serve --data-dir");
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("import-csv on a data-dir with only an unrelated file does not create vault DBs", async () => {
    const { root, dataDir, masterKeyFile } = workspace();
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dataDir, "notes.txt"), "nope\n", { mode: 0o600 });
    const csv = path.join(root, "points.csv");
    writeFileSync(csv, "occurred_at,metric,value\n2024-01-01T00:00:00Z,heart_rate,60\n");
    const imported = await runTonacle([
      "admin",
      "import-csv",
      "--data-dir",
      dataDir,
      "--master-key-file",
      masterKeyFile,
      "--domain",
      "health",
      "--source",
      "x",
      "--sensitivity",
      "secret",
      "--file",
      csv,
    ]);
    expect(imported.code).not.toBe(0);
    expect(imported.stderr).toContain(vaultNotInitializedMessage(dataDir));
    expect(readdirSync(dataDir)).toEqual(["notes.txt"]);
  });

  it("serve on a file path says data dir is not a directory", async () => {
    const { root, masterKeyFile } = workspace();
    const asFile = path.join(root, "not-a-dir");
    writeFileSync(asFile, "x\n", { mode: 0o600 });
    const serve = await runTonacle(
      ["serve", "--data-dir", asFile, "--master-key-file", masterKeyFile, "--http-port", "0"],
      { timeoutMs: 8_000 },
    );
    expect(serve.code).not.toBe(0);
    expect(serve.stderr).toContain(DATA_DIR_NOT_A_DIRECTORY);
    expect(serve.stderr).not.toMatch(/EEXIST/);
  });

  it("reset-audit on a file path says data dir is not a directory", async () => {
    const { root, masterKeyFile } = workspace();
    const asFile = path.join(root, "not-a-dir");
    writeFileSync(asFile, "x\n", { mode: 0o600 });
    const reset = await runTonacle([
      "admin",
      "reset-audit",
      "--acknowledge-loss",
      "--data-dir",
      asFile,
      "--master-key-file",
      masterKeyFile,
    ]);
    expect(reset.code).not.toBe(0);
    expect(reset.stderr).toContain(DATA_DIR_NOT_A_DIRECTORY);
    expect(reset.stderr).not.toMatch(/EEXIST/);
  });

  it("reset-audit when flock fails to launch says serve lock unavailable", async () => {
    const { dataDir, masterKeyFile } = workspace();
    const vault = openVault(dataDir, MASTER);
    vault.close();
    const binDir = mkdtempSync(path.join(tmpdir(), "tonacle-bad-flock-"));
    dirs.push(binDir);
    // Directory named flock passes X_OK but spawn fails (EISDIR) → unavailable.
    mkdirSync(path.join(binDir, "flock"), { mode: 0o755 });
    chmodSync(path.join(binDir, "flock"), 0o755);
    const reset = await runTonacle(
      [
        "admin",
        "reset-audit",
        "--acknowledge-loss",
        "--data-dir",
        dataDir,
        "--master-key-file",
        masterKeyFile,
      ],
      { env: { PATH: binDir } },
    );
    expect(reset.code).not.toBe(0);
    expect(reset.stderr).toContain(SERVE_LOCK_UNAVAILABLE);
    expect(reset.stderr).not.toContain("refuse reset-audit while serve is running");
  });

  it("fake flock exiting nonzero (not 1) is serve lock unavailable", async () => {
    const { dataDir, masterKeyFile } = workspace();
    const vault = openVault(dataDir, MASTER);
    vault.close();
    const binDir = mkdtempSync(path.join(tmpdir(), "tonacle-fake-flock-"));
    dirs.push(binDir);
    writeFileSync(path.join(binDir, "flock"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    chmodSync(path.join(binDir, "flock"), 0o755);
    const reset = await runTonacle(
      [
        "admin",
        "reset-audit",
        "--acknowledge-loss",
        "--data-dir",
        dataDir,
        "--master-key-file",
        masterKeyFile,
      ],
      { env: { PATH: binDir } },
    );
    expect(reset.code).not.toBe(0);
    expect(reset.stderr).toContain(SERVE_LOCK_UNAVAILABLE);
    expect(reset.stderr).not.toContain("refuse reset-audit while serve is running");
  });

  it("empty control.db alone: import-csv refuses and keeps 0755", async () => {
    const { root, dataDir, masterKeyFile } = workspace();
    mkdirSync(dataDir, { recursive: true, mode: 0o755 });
    chmodSync(dataDir, 0o755);
    writeFileSync(path.join(dataDir, CONTROL_DB_FILE), "", { mode: 0o600 });
    const csv = path.join(root, "points.csv");
    writeFileSync(csv, "occurred_at,metric,value\n2024-01-01T00:00:00Z,heart_rate,60\n");
    const imported = await runTonacle([
      "admin",
      "import-csv",
      "--data-dir",
      dataDir,
      "--master-key-file",
      masterKeyFile,
      "--domain",
      "health",
      "--source",
      "x",
      "--sensitivity",
      "secret",
      "--file",
      csv,
    ]);
    expect(imported.code).not.toBe(0);
    expect(imported.stderr).toContain("incomplete vault");
    expect(imported.stderr).toContain("missing:");
    expect(statSync(dataDir).mode & 0o777).toBe(0o755);
    expect(readdirSync(dataDir)).toEqual([CONTROL_DB_FILE]);
  });

  it("vault without home.db is refused", async () => {
    const { dataDir, masterKeyFile } = workspace();
    const vault = openVault(dataDir, MASTER);
    vault.close();
    unlinkSync(path.join(dataDir, "home.db"));
    const reset = await runTonacle([
      "admin",
      "reset-audit",
      "--acknowledge-loss",
      "--data-dir",
      dataDir,
      "--master-key-file",
      masterKeyFile,
    ]);
    expect(reset.code).not.toBe(0);
    expect(reset.stderr).toContain(incompleteVaultMessage(dataDir, ["home.db"]));
  });

  it("control.db alone: reset-audit refuses", async () => {
    const { dataDir, masterKeyFile } = workspace();
    mkdirSync(dataDir, { recursive: true, mode: 0o755 });
    writeFileSync(path.join(dataDir, CONTROL_DB_FILE), "x", { mode: 0o600 });
    const reset = await runTonacle([
      "admin",
      "reset-audit",
      "--acknowledge-loss",
      "--data-dir",
      dataDir,
      "--master-key-file",
      masterKeyFile,
    ]);
    expect(reset.code).not.toBe(0);
    expect(reset.stderr).toContain("incomplete vault");
    expect(reset.stderr).toContain("home.db");
  });

  it("data-dir path with a control character is refused", async () => {
    const { masterKeyFile } = workspace();
    const bad = `/tmp/tonacle-\u0001-ctrl`;
    const reset = await runTonacle([
      "admin",
      "reset-audit",
      "--acknowledge-loss",
      "--data-dir",
      bad,
      "--master-key-file",
      masterKeyFile,
    ]);
    expect(reset.code).not.toBe(0);
    expect(reset.stderr).toContain(DATA_DIR_PATH_CONTROL_CHAR);
  });
});
