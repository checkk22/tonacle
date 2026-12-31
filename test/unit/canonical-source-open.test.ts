import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONTROL_DB_FILE } from "../../src/contracts/keys.js";
import { deriveControlKey, openSqlCipher } from "../../src/storage/sqlcipher.js";
import { openVault, PRE_NORMALIZATION_VAULT } from "../../src/vault/vault.js";

const MASTER = Buffer.from("unit-test-master-canonical-source");

describe("vault open refuses non-canonical stored sources", () => {
  let dir = "";

  afterEach(() => {
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  it("refuses a vault whose ingest token source is Sensor", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-canonical-"));
    const vaultDir = path.join(dir, "vault");
    const vault = openVault(vaultDir, MASTER);
    vault.tokens.mintIngest("health", "sensor", "2099-01-01T00:00:00Z");
    vault.close();
    const writer = openSqlCipher(path.join(vaultDir, CONTROL_DB_FILE), deriveControlKey(MASTER));
    writer.insertToken({
      token_id: "planted-sensor",
      token_hash: "11".repeat(32),
      kind: "ingest",
      grant_json: JSON.stringify({
        domain: "health",
        source: "Sensor",
        allowed_kinds: ["metric"],
        allowed_tags: [],
      }),
      expires_at: "2099-01-01T00:00:00.000Z",
      issued_at: "2024-01-01T00:00:00.000Z",
      revoked: 0,
    });
    writer.close();
    expect(() => openVault(vaultDir, MASTER)).toThrow(PRE_NORMALIZATION_VAULT);
  });
});
