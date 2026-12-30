/** CLI refusals: missing data-dir before lock, and missing util-linux flock. */
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runTonacle } from "../../harness/lib/cli.js";
import { startServer as startHarnessServer } from "../../harness/lib/server.js";
import { CONTROL_DB_FILE } from "../../src/contracts/keys.js";
import { DATA_DIR_NOT_FOUND } from "../../src/storage/schema-check.js";
import { SERVE_LOCK_UNAVAILABLE } from "../../src/vault/serve-lock.js";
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

  function pathWithoutFlock(): string {
    const empty = mkdtempSync(path.join(tmpdir(), "tonacle-no-flock-bin-"));
    dirs.push(empty);
    return empty;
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

  it("serve with PATH without flock refuses and creates nothing", async () => {
    const { dataDir, masterKeyFile } = workspace();
    const serve = await runTonacle(
      [
        "serve",
        "--data-dir",
        dataDir,
        "--master-key-file",
        masterKeyFile,
        "--http-port",
        "0",
      ],
      { env: { PATH: pathWithoutFlock() }, timeoutMs: 8_000 },
    );
    expect(serve.code).not.toBe(0);
    expect(serve.stderr).toContain(SERVE_LOCK_UNAVAILABLE);
    expect(existsSync(dataDir)).toBe(false);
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
      {
      timeoutMs: 8_000,
      envReplace: Object.fromEntries(
        Object.entries(process.env).filter(([k]) => k !== "TONACLE_IN_CONTAINER"),
      ),
    },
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
      { timeoutMs: 8_000, env: { ...process.env, TONACLE_IN_CONTAINER: "1" } },
    );
    expect(serve.code).not.toBe(0);
    expect(serve.stderr).toMatch(/::/);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("serve --http-bind 0.0.0.0 --container-bind-any in a container warns and advertises loopback baseUrl", async () => {
    const { root, dataDir, masterKeyFile } = workspace();
    const readyFile = path.join(root, "ready.json");
    const server = await startHarnessServer({
      dataDir,
      masterKeyFile,
      readyFile,
      bind: "0.0.0.0",
      publicPort: 28787,
      containerBindAny: true,
      env: { TONACLE_IN_CONTAINER: "1" },
    });
    try {
      expect(server.stderr).toMatch(/http-bind|public-port|0\.0\.0\.0/);
      expect(server.baseUrl).toBe("http://127.0.0.1:28787");
    } finally {
      await server.stop();
    }
  });

  it("reset-audit with PATH without flock refuses and leaves the vault unchanged", async () => {
    const { dataDir, masterKeyFile } = workspace();
    const vault = openVault(dataDir, MASTER);
    vault.close();
    const before = readdirSync(dataDir).sort();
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
      { env: { PATH: pathWithoutFlock() } },
    );
    expect(reset.code).not.toBe(0);
    expect(reset.stderr).toContain(SERVE_LOCK_UNAVAILABLE);
    expect(readdirSync(dataDir).sort()).toEqual(before);
    expect(existsSync(path.join(dataDir, CONTROL_DB_FILE))).toBe(true);
    const reopened = openVault(dataDir, MASTER, { auditChainVerify: true });
    expect(reopened.audit.verify()).toMatchObject({ ok: true, resets: 0 });
    reopened.close();
  });
});
