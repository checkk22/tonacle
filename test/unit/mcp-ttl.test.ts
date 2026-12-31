import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_MCP_TOKEN_TTL_MS, MCP_TOKEN_TTL_EXCEEDED } from "../../src/contracts/policy.js";
import { openVault, type Vault } from "../../src/vault/vault.js";

const MASTER = Buffer.from("unit-test-master");

const base = {
  domains: ["health"] as const,
  kinds: ["metric"] as const,
  allowed_fields: ["value"] as const,
  mode: "aggregate_only" as const,
  min_bucket_size: 5,
  max_sensitivity: "secret" as const,
  granularity: "all" as const,
  allowed_metrics: ["heart_rate"],
  not_before: "2024-11-04T00:00:00.000Z",
};

describe("MCP token 90-day expires_at ceiling", () => {
  let dir: string;
  let vault: Vault;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-ttl-"));
    vault = openVault(path.join(dir, "vault"), MASTER);
  });

  afterEach(() => {
    vault.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("accepts 90d − 1s and 90d exactly, refuses 90d + 1s at mint", () => {
    const under = vault.tokens.mintMcp({
      ...base,
      expires_at: new Date(Date.now() + MAX_MCP_TOKEN_TTL_MS - 1000).toISOString(),
    });
    expect(under.token.startsWith("tnc_")).toBe(true);

    const exact = vault.tokens.mintMcp({
      ...base,
      expires_at: new Date(Date.now() + MAX_MCP_TOKEN_TTL_MS).toISOString(),
    });
    expect(exact.token.startsWith("tnc_")).toBe(true);

    expect(() =>
      vault.tokens.mintMcp({
        ...base,
        expires_at: new Date(Date.now() + MAX_MCP_TOKEN_TTL_MS + 1000).toISOString(),
      }),
    ).toThrow(MCP_TOKEN_TTL_EXCEEDED);
  });

  it("refuses rotate beyond 90 days even with --allow-widen", () => {
    const short = vault.tokens.mintMcp({
      ...base,
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    expect(() =>
      vault.rotateMcpToken(
        short.token_id,
        {
          ...base,
          expires_at: new Date(Date.now() + MAX_MCP_TOKEN_TTL_MS + 1000).toISOString(),
        },
        true,
      ),
    ).toThrow(MCP_TOKEN_TTL_EXCEEDED);
  });
});
