import {
  HEALTH_TOOL,
  assertCallOk,
  assertEqual,
  assertExactWeekSeries,
  assertImportCounts,
  assertNotEqual,
  callToolCaptured,
  countDecisions,
  csvLines,
  describe,
  expectAuditChainValid,
  expectOpaqueDenial,
  importHealthCsv,
  mintHealthAggregateToken,
  mintWeekToken,
  revokeToken,
  rotateToken,
  runTonacle,
  scenarioTest,
  withMcpSession,
  withVaultSession,
  writePolicyFile,
} from "../lib/scenario.js";

const ARGS = { metric: "heart_rate" };

// Closed weeks: 2024-W45 / W46 / W47 (Mondays 11-04, 11-11, 11-18).
const W45 = csvLines("2024-11-04T08:00:00Z", [60, 70, 80, 90, 100]);
const W46 = csvLines("2024-11-11T08:00:00Z", [100, 100, 110, 120, 120]);
const W47 = csvLines("2024-11-18T08:00:00Z", [50, 50, 50, 50, 50]);

describe("Scenario G — MCP token access periods", () => {
  scenarioTest("G1 not_after that is not a Monday is refused at mint", async () => {
    await withVaultSession(async (session) => {
      const midWeek = writePolicyFile(
        session.ws.root,
        {
          domains: ["health"],
          kinds: ["metric"],
          allowed_fields: ["value"],
          mode: "aggregate_only",
          min_bucket_size: 5,
          max_sensitivity: "secret",
          granularity: "week",
          expires_at: "2099-01-01T00:00:00Z",
          allowed_metrics: ["heart_rate"],
          not_before: "2024-11-04T00:00:00Z",
          // Wednesday — would peel mid-week under a week token.
          not_after: "2024-11-06T00:00:00Z",
        },
        "mid-week-not-after.json",
      );
      const minted = await runTonacle(
        [
          "admin",
          "mint-mcp-token",
          "--data-dir",
          session.ws.dataDir,
          "--master-key-file",
          session.ws.masterKeyFile,
          "--policy-file",
          midWeek,
          "--json",
        ],
        { timeoutMs: 10_000 },
      );
      assertNotEqual(minted.code, 0, "mid-week not_after must be refused at mint");
      assertEqual(
        (minted.stderr + minted.stdout).includes("invalid MCP policy"),
        true,
        "mint error names invalid MCP policy",
      );
      assertEqual(
        (minted.stderr + minted.stdout).includes("2024-11-11T00:00:00.000Z"),
        true,
        "mint error proposes the next Monday ISO for not_after",
      );
    });
  });

  scenarioTest("G2 sliding_weeks with granularity all is refused at mint", async () => {
    await withVaultSession(async (session) => {
      const slidingAll = writePolicyFile(
        session.ws.root,
        {
          domains: ["health"],
          kinds: ["metric"],
          allowed_fields: ["value"],
          mode: "aggregate_only",
          min_bucket_size: 5,
          max_sensitivity: "secret",
          granularity: "all",
          expires_at: "2099-01-01T00:00:00Z",
          allowed_metrics: ["heart_rate"],
          not_before: "2024-11-04T00:00:00Z",
          window: { kind: "sliding_weeks", weeks: 4 },
        },
        "sliding-on-all.json",
      );
      const minted = await runTonacle(
        [
          "admin",
          "mint-mcp-token",
          "--data-dir",
          session.ws.dataDir,
          "--master-key-file",
          session.ws.masterKeyFile,
          "--policy-file",
          slidingAll,
          "--json",
        ],
        { timeoutMs: 10_000 },
      );
      assertNotEqual(minted.code, 0, "sliding_weeks on all must be refused at mint");
      assertEqual(
        (minted.stderr + minted.stdout).includes("invalid MCP policy"),
        true,
        "mint error names invalid MCP policy",
      );
    });
  });

  scenarioTest(
    "G3 overlapping not_after bounds do not isolate less than a week",
    async () => {
      await withVaultSession(async (session) => {
        assertImportCounts(await importHealthCsv(session, [...W45, ...W46, ...W47]), 15, 0);

        // End exclusive after W45 vs after W46 — difference is exactly one closed week.
        const early = await mintWeekToken(session, {
          not_before: "2024-11-04T00:00:00Z",
          not_after: "2024-11-11T00:00:00Z",
        });
        const late = await mintWeekToken(session, {
          not_before: "2024-11-04T00:00:00Z",
          not_after: "2024-11-18T00:00:00Z",
        });

        await withMcpSession(session, early.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
          assertCallOk(call);
          assertExactWeekSeries(call.result, [{ count: 5, avg: 80, bucket: "2024-W45" }]);
        });
        await withMcpSession(session, late.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
          assertCallOk(call);
          assertExactWeekSeries(call.result, [
            { count: 5, avg: 80, bucket: "2024-W45" },
            { count: 5, avg: 110, bucket: "2024-W46" },
          ]);
        });
      });
    },
  );

  scenarioTest(
    "G4 sliding week window: two reads a week apart stay week-granular",
    async () => {
      await withVaultSession(async (session) => {
        assertImportCounts(await importHealthCsv(session, [...W45, ...W46, ...W47]), 15, 0);

        // Absolute upper = Monday after W47 → closed weeks end at W47.
        // Sliding 2 weeks → W46+W47. A one-week shift of not_after → W45+W46.
        const first = await mintWeekToken(session, {
          not_before: "2024-11-04T00:00:00Z",
          not_after: "2024-11-25T00:00:00Z",
          window: { kind: "sliding_weeks", weeks: 2 },
        });
        const second = await mintWeekToken(session, {
          not_before: "2024-11-04T00:00:00Z",
          not_after: "2024-11-18T00:00:00Z",
          window: { kind: "sliding_weeks", weeks: 2 },
        });

        await withMcpSession(session, first.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
          assertCallOk(call);
          assertExactWeekSeries(call.result, [
            { count: 5, avg: 110, bucket: "2024-W46" },
            { count: 5, avg: 50, bucket: "2024-W47" },
          ]);
        });
        await withMcpSession(session, second.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
          assertCallOk(call);
          assertExactWeekSeries(call.result, [
            { count: 5, avg: 80, bucket: "2024-W45" },
            { count: 5, avg: 110, bucket: "2024-W46" },
          ]);
        });
      });
    },
  );

  scenarioTest("G5 rotate-token is atomic and audited once", async () => {
    await withVaultSession(async (session) => {
      assertImportCounts(await importHealthCsv(session, W45), 5, 0);
      const original = await mintHealthAggregateToken(session, {
        not_before: "2024-11-04T00:00:00Z",
      });

      const nextPolicy = writePolicyFile(
        session.ws.root,
        {
          domains: ["health"],
          kinds: ["metric"],
          allowed_fields: ["value"],
          mode: "aggregate_only",
          min_bucket_size: 5,
          max_sensitivity: "top_secret",
          granularity: "all",
          expires_at: "2099-01-01T00:00:00Z",
          allowed_metrics: ["heart_rate"],
          not_before: "2024-11-04T00:00:00Z",
        },
        "rotate-next.json",
      );
      const rotated = await rotateToken({
        dataDir: session.ws.dataDir,
        masterKeyFile: session.ws.masterKeyFile,
        tokenId: original.token_id,
        policyFile: nextPolicy,
      });
      session.tokens.push(rotated.token);

      await withMcpSession(session, original.token, async (mcp) => {
        expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
      });
      await withMcpSession(session, rotated.token, async (mcp) => {
        const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(call);
      });

      const audit = await expectAuditChainValid({
        dataDir: session.ws.dataDir,
        masterKeyFile: session.ws.masterKeyFile,
      });
      const expectedId =
        "admin:rotate-token:" +
        JSON.stringify({ from: original.token_id, to: rotated.token_id });
      const matches = audit.entries.filter((e) => e.token_id === expectedId);
      assertEqual(matches.length, 1, "exactly one rotate audit entry linking both ids");
      assertEqual(matches[0]?.decision, "allow", "rotate audit is allow");

      // Failed rotate (bad policy) must leave the live token intact.
      const badPolicy = writePolicyFile(
        session.ws.root,
        {
          domains: ["health"],
          kinds: ["metric"],
          allowed_fields: ["value"],
          mode: "aggregate_only",
          min_bucket_size: 5,
          max_sensitivity: "secret",
          granularity: "all",
          expires_at: "2099-01-01T00:00:00Z",
          allowed_metrics: ["heart_rate"],
          not_before: "2024-11-04T00:00:00Z",
          not_after: "2024-11-06T00:00:00Z",
        },
        "rotate-bad.json",
      );
      const failed = await runTonacle(
        [
          "admin",
          "rotate-token",
          "--data-dir",
          session.ws.dataDir,
          "--master-key-file",
          session.ws.masterKeyFile,
          "--token-id",
          rotated.token_id,
          "--policy-file",
          badPolicy,
          "--json",
        ],
        { timeoutMs: 10_000 },
      );
      assertNotEqual(failed.code, 0, "rotate with mid-week not_after must fail");
      await withMcpSession(session, rotated.token, async (mcp) => {
        const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(call);
      });

      await revokeToken({
        dataDir: session.ws.dataDir,
        masterKeyFile: session.ws.masterKeyFile,
        tokenId: rotated.token_id,
      });
      const revokedRotate = await runTonacle(
        [
          "admin",
          "rotate-token",
          "--data-dir",
          session.ws.dataDir,
          "--master-key-file",
          session.ws.masterKeyFile,
          "--token-id",
          rotated.token_id,
          "--policy-file",
          nextPolicy,
          "--json",
        ],
        { timeoutMs: 10_000 },
      );
      assertNotEqual(revokedRotate.code, 0, "rotate of revoked token must fail");
    });
  });

  scenarioTest(
    "G6 expired token read is opaque PERMISSION_DENIED and audited",
    async () => {
      await withVaultSession(async (session) => {
        assertImportCounts(await importHealthCsv(session, W45), 5, 0);
        const expired = await mintHealthAggregateToken(session, {
          not_before: "2024-11-04T00:00:00Z",
          // Fixed past instant — scenarios cannot use the Date global.
          expires_at: "2000-01-01T00:00:00.000Z",
        });
        const before = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        const denies = countDecisions(before.entries, "deny");
        await withMcpSession(session, expired.token, async (mcp) => {
          expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
        });
        const after = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        assertEqual(countDecisions(after.entries, "deny"), denies + 1, "expired read audited deny");
      });
    },
  );
});
