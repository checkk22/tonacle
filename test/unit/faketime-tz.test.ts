import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mintMcpToken, rotateToken, runTonacle } from "../../harness/lib/cli.js";
import { faketimeEnv } from "../../harness/lib/faketime.js";
import { writePolicyFile } from "../../harness/lib/fixtures.js";
import { withVaultSession } from "../../harness/lib/lifecycle.js";

describe("faketimeEnv TZ isolation", () => {
  it("always pins TZ=UTC on the child env", () => {
    const env = faketimeEnv("2024-01-01T00:00:00.000Z");
    expect(env["TZ"]).toBe("UTC");
    expect(env["FAKETIME"]?.startsWith("@")).toBe(true);
  });
});

describe("G9 renewals under Europe/Paris parent TZ", () => {
  let prevTz: string | undefined;

  beforeEach(() => {
    prevTz = process.env["TZ"];
    process.env["TZ"] = "Europe/Paris";
  });

  afterEach(() => {
    if (prevTz === undefined) {
      delete process.env["TZ"];
    } else {
      process.env["TZ"] = prevTz;
    }
  });

  it("refuses expiry beyond origin duration when the parent is Europe/Paris", async () => {
    await withVaultSession(async (session) => {
      const basePolicy = {
        domains: ["health"],
        kinds: ["metric"],
        allowed_fields: ["value"],
        mode: "aggregate_only",
        min_bucket_size: 5,
        max_sensitivity: "top_secret",
        granularity: "all",
        allowed_metrics: ["heart_rate"],
        not_before: "2024-11-04T00:00:00Z",
      };
      const hourPolicy = writePolicyFile(
        session.ws.root,
        { ...basePolicy, expires_at: "2024-01-01T00:55:00.000Z" },
        "paris-hour.json",
      );
      const hour = await mintMcpToken({
        dataDir: session.ws.dataDir,
        masterKeyFile: session.ws.masterKeyFile,
        policyFile: hourPolicy,
        env: faketimeEnv("2024-01-01T00:00:00.000Z"),
      });
      session.tokens.push(hour.token);
      const renewAt = faketimeEnv("2024-06-15T12:00:00.000Z");
      expect(renewAt["TZ"]).toBe("UTC");
      const overHour = writePolicyFile(
        session.ws.root,
        { ...basePolicy, expires_at: "2024-06-15T13:05:00.000Z" },
        "paris-over.json",
      );
      const refused = await runTonacle(
        [
          "admin",
          "rotate-token",
          "--data-dir",
          session.ws.dataDir,
          "--master-key-file",
          session.ws.masterKeyFile,
          "--token-id",
          hour.token_id,
          "--policy-file",
          overHour,
          "--json",
        ],
        { timeoutMs: 10_000, env: renewAt },
      );
      expect(refused.code).not.toBe(0);
      expect(refused.stderr + refused.stdout).toContain("refuses to widen");

      const underHour = writePolicyFile(
        session.ws.root,
        { ...basePolicy, expires_at: "2024-06-15T12:50:00.000Z" },
        "paris-under.json",
      );
      const renewed = await rotateToken({
        dataDir: session.ws.dataDir,
        masterKeyFile: session.ws.masterKeyFile,
        tokenId: hour.token_id,
        policyFile: underHour,
        env: renewAt,
      });
      session.tokens.push(renewed.token);
      expect(renewed.token.startsWith("tnc_")).toBe(true);
    });
  });
});
