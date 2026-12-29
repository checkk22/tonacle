import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applySensitivityFloor } from "../../src/contracts/sensitivity.js";
import { newRequestId } from "../../src/contracts/tokens.js";
import { assertLoopbackHost } from "../../src/server/loopback.js";
import { applyDomainMigration } from "../../src/storage/migrate.js";
import {
  deriveDomainKey,
  openSqlCipher,
} from "../../src/storage/sqlcipher.js";
import {
  createCapabilityTokenPort,
  mintMcpToken,
} from "../../src/tokens/service.js";
import { openVault } from "../../src/vault.js";

const MASTER = "test-master-passphrase-NOT-FOR-PRODUCTION";

describe("Tranche 1 gates", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("refuses non-loopback http host", () => {
    expect(() => assertLoopbackHost("0.0.0.0")).toThrow(/non-loopback/);
    expect(() => assertLoopbackHost("192.168.1.1")).toThrow(/non-loopback/);
    expect(() => assertLoopbackHost("127.0.0.1")).not.toThrow();
    expect(() => assertLoopbackHost("localhost")).not.toThrow();
  });

  it("refuses filtered policy at MCP token mint", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-filt-"));
    const vault = openVault(dir, Buffer.from(MASTER, "utf8"));
    const policyFile = path.join(dir, "filtered.json");
    writeFileSync(
      policyFile,
      JSON.stringify({
        domains: ["health"],
        kinds: ["metric"],
        allowed_fields: ["value"],
        mode: "filtered",
        min_bucket_size: 5,
        expires_at: "2099-01-01T00:00:00Z",
      }),
    );
    expect(() => vault.mintMcp(policyFile)).toThrow(/filtered/);
    vault.close();
  });

  it("expired MCP token fails verification on every request (no cache)", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-exp-"));
    const vault = openVault(dir, Buffer.from(MASTER, "utf8"));
    const policyFile = path.join(dir, "expired.json");
    writeFileSync(
      policyFile,
      JSON.stringify({
        domains: ["health"],
        kinds: ["metric"],
        allowed_fields: ["value"],
        mode: "aggregate_only",
        min_bucket_size: 5,
        expires_at: "2000-01-01T00:00:00Z",
      }),
    );
    const minted = mintMcpToken(vault.controlDb, policyFile);
    const port = createCapabilityTokenPort(vault.controlDb);
    const verified = await port.verifyMcpToken(
      minted.token,
      new Date(),
      newRequestId("r1"),
    );
    expect(verified).toBeNull();
    vault.close();
  });

  it("SQLite insertRecord rejects sensitivity below domain floor", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-floor-sql-"));
    const file = path.join(dir, "health.db");
    const db = openSqlCipher(file, deriveDomainKey(MASTER, "health"));
    applyDomainMigration(db);
    db.setSensitivityFloor("metric", "secret");
    expect(() =>
      db.insertRecord({
        id: "r-public",
        kind: "metric",
        sensitivity: "public",
        source: "source-x",
        occurred_at: new Date().toISOString(),
        payload_json: "{}",
        created_at: new Date().toISOString(),
        tombstoned_at: null,
      }),
    ).toThrow(/sensitivity below domain floor|ABORT/i);
    const floored = applySensitivityFloor("health", "metric", "public");
    expect(floored.value).toBe("secret");
    db.insertRecord({
      id: "r-secret",
      kind: "metric",
      sensitivity: floored.value,
      source: "source-x",
      occurred_at: new Date().toISOString(),
      payload_json: "{}",
      created_at: new Date().toISOString(),
      tombstoned_at: null,
    });
    db.close();
  });
});
