import {
  CANARY_SECRET,
  HEALTH_TOOL,
  IMPORT_AUDIT_TOKEN_ID,
  assertCallOk,
  assertEqual,
  assertExactAggregate,
  assertExactWeekSeries,
  assertImportCounts,
  assertImportRejected,
  assertNoCsvLeak,
  assertNotEqual,
  callToolCaptured,
  countDecisions,
  csvLines,
  currentWeekCsvLines,
  describe,
  expectAuditChainValid,
  expectOpaqueDenial,
  importHealthCsv,
  listToolNames,
  mintHealthAggregateToken,
  mintWeekToken,
  restartVaultServer,
  runTonacle,
  scenarioTest,
  soonMcpExpiresAt,
  withMcpSession,
  withVaultSession,
  writePolicyFile,
} from "../lib/scenario.js";

const ARGS = { metric: "heart_rate" };
const BAD_VALUE = "value must be a finite number";
const CONFLICT = "conflicting value for an existing point";

// 2024-W45 starts Monday 2024-11-04. W46 is listed first to prove ordering.
const W45 = csvLines("2024-11-04T08:00:00Z", [60, 70, 80, 90, 100]);
const W46 = csvLines("2024-11-11T08:00:00Z", [100, 100, 110, 120, 120]);
const W47 = csvLines("2024-11-18T08:00:00Z", [50, 50, 50, 50, 50]);
const EXPECTED = [
  { count: 5, avg: 80, bucket: "2024-W45" },
  { count: 5, avg: 110, bucket: "2024-W46" },
];

describe("Scenario D — CSV import and week aggregates", () => {
  scenarioTest("D1 import while serving, week series, idempotence, atomic rejection", async () => {
    await withVaultSession(async (session) => {
      const week = await mintWeekToken(session);
      await withMcpSession(session, week.token, async (mcp) => {
        expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));

        assertImportCounts(await importHealthCsv(session, [...W46, ...W45]), 10, 0);
        const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(call);
        assertExactWeekSeries(call.result, EXPECTED);

        for (const extra of [
          { period: "2024-W45" },
          { since: "2024-11-01T00:00:00Z" },
          { granularity: "all" },
        ]) {
          expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, { ...ARGS, ...extra }));
        }

        assertImportCounts(await importHealthCsv(session, [...W45, ...W46]), 0, 10);
        // Same instant written with another offset.
        assertImportCounts(
          await importHealthCsv(session, ["2024-11-04T09:00:00+01:00,heart_rate,60"]),
          0,
          1,
        );

        // A full new week precedes each bad row: a partial write would show up.
        const reject = async (bad: string, reason: string) =>
          assertImportRejected(await importHealthCsv(session, [...W47, bad]), 7, reason);
        await reject(`2024-11-19T08:00:00Z,heart_rate,${CANARY_SECRET}`, BAD_VALUE);
        await reject("2024-11-19T08:00:00Z,heart_rate,1e999", BAD_VALUE);
        await reject("2024-11-19T08:00:00,heart_rate,1", "occurred_at must be ISO-8601 with timezone");
        await reject("2024-11-19T08:00:00Z,heart_rate,1,public", "expected 3 columns");
        await reject("2024-11-04T08:00:00Z,heart_rate,98765", CONFLICT);

        const after = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(after);
        assertExactWeekSeries(after.result, EXPECTED);

        // Overlap: the rejected rows were never stored.
        assertImportCounts(await importHealthCsv(session, [...W46, ...W47]), 5, 5);
        const overlap = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(overlap);
        assertExactWeekSeries(overlap.result, [...EXPECTED, { count: 5, avg: 50, bucket: "2024-W47" }]);
      });

      const total = await mintHealthAggregateToken(session);
      await withMcpSession(session, total.token, async (mcp) => {
        const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(call);
        assertExactAggregate(call.result, { count: 15, avg: 80, bucket: "all" });
      });

      const audit = await expectAuditChainValid({
        dataDir: session.ws.dataDir,
        masterKeyFile: session.ws.masterKeyFile,
      });
      const decisions = audit.entries
        .filter((e) => e.token_id === IMPORT_AUDIT_TOKEN_ID)
        .map((e) => e.decision)
        .join(",");
      assertEqual(decisions, "allow,allow,allow,deny,deny,deny,deny,deny,allow", "import audit");
      assertNoCsvLeak(session, JSON.stringify(audit.entries), [CANARY_SECRET, "98765", "2024-11-04"]);
    });
  });

  scenarioTest("D2 open and undersized weeks are omitted; sensitivity then threshold per week", async () => {
    await withVaultSession(async (session) => {
      const week = await mintWeekToken(session, { max_sensitivity: "secret" });
      const capped = await mintWeekToken(session, { max_sensitivity: "internal" });
      const coarse = await mintWeekToken(session, { min_bucket_size: 6 });

      // Current week, a future week, and 4 visible + 1 hidden point in W46.
      assertImportCounts(await importHealthCsv(session, currentWeekCsvLines([1, 2, 3, 4, 5])), 5, 0);
      assertImportCounts(await importHealthCsv(session, csvLines("2999-01-04T08:00:00Z", [1, 2, 3, 4, 5])), 5, 0);
      assertImportCounts(await importHealthCsv(session, W46.slice(0, 4)), 4, 0);
      assertImportCounts(await importHealthCsv(session, W46.slice(4), "top_secret"), 1, 0);

      await withMcpSession(session, week.token, async (mcp) => {
        expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));

        // Imported as public: raised to the health floor. Full week published once threshold met.
        const six = [...W45, ...csvLines("2024-11-04T07:00:00Z", [500])];
        assertImportCounts(await importHealthCsv(session, six, "public"), 6, 0);
        const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(call);
        assertExactWeekSeries(call.result, [{ count: 6, avg: 150, bucket: "2024-W45" }]);
      });
      for (const token of [capped.token, coarse.token]) {
        await withMcpSession(session, token, async (mcp) => {
          expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
        });
      }
    });
  });

  scenarioTest("D3 metric allowlist, not_before window, tools/list hides DB metrics", async () => {
    await withVaultSession(async (session) => {
      assertImportCounts(await importHealthCsv(session, W45), 5, 0);
      assertImportCounts(
        await importHealthCsv(session, [
          "2024-11-04T10:00:00Z,steps,1000",
          "2024-11-04T11:00:00Z,steps,1100",
          "2024-11-05T10:00:00Z,steps,1200",
          "2024-11-06T10:00:00Z,steps,1300",
          "2024-11-07T10:00:00Z,steps,1400",
        ]),
        5,
        0,
      );

      const windowed = await mintHealthAggregateToken(session, {
        not_before: "2024-11-11T00:00:00Z",
      });
      await withMcpSession(session, windowed.token, async (mcp) => {
        expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
      });

      assertImportCounts(await importHealthCsv(session, W46), 5, 0);
      await withMcpSession(session, windowed.token, async (mcp) => {
        const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(call);
        assertExactAggregate(call.result, { count: 5, avg: 110, bucket: "all" });
      });

      const listed = await mintWeekToken(session, { allowed_metrics: ["heart_rate"] });
      const before = await expectAuditChainValid({
        dataDir: session.ws.dataDir,
        masterKeyFile: session.ws.masterKeyFile,
      });
      const denies = countDecisions(before.entries, "deny");
      await withMcpSession(session, listed.token, async (mcp) => {
        const beforeList = session.rawMcpBodies.length;
        const names = await listToolNames(mcp);
        assertEqual(names.join(","), HEALTH_TOOL, "tools/list domains only");
        const listBlob = session.rawMcpBodies.slice(beforeList).join("\n");
        assertEqual(listBlob.includes("steps"), false, "tools/list must not reveal DB metrics");
        assertEqual(listBlob.includes("heart_rate"), false, "tools/list must not enum allowlist");
        expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, { metric: "steps" }));
      });
      const after = await expectAuditChainValid({
        dataDir: session.ws.dataDir,
        masterKeyFile: session.ws.masterKeyFile,
      });
      assertEqual(countDecisions(after.entries, "deny"), denies + 1, "unknown metric audited deny");
    });
  });

  scenarioTest("D4 seven daily points publish fully; late point frozen across restart", async () => {
    await withVaultSession(async (session) => {
      const week = await mintWeekToken(session);
      const daily = csvLines("2024-11-04T08:00:00Z", [10, 20, 30, 40, 50, 60, 70]);
      assertImportCounts(await importHealthCsv(session, daily), 7, 0, 0);

      await withMcpSession(session, week.token, async (mcp) => {
        const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(call);
        assertExactWeekSeries(call.result, [{ count: 7, avg: 40, bucket: "2024-W45" }]);
      });

      // Late points are stored but excluded_frozen > 0; published snapshot stays put.
      assertImportCounts(
        await importHealthCsv(session, csvLines("2024-11-04T07:00:00Z", [999])),
        1,
        0,
        1,
      );
      await withMcpSession(session, week.token, async (mcp) => {
        const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(call);
        assertExactWeekSeries(call.result, [{ count: 7, avg: 40, bucket: "2024-W45" }]);
      });

      await restartVaultServer(session);
      await withMcpSession(session, week.token, async (mcp) => {
        const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(call);
        assertExactWeekSeries(call.result, [{ count: 7, avg: 40, bucket: "2024-W45" }]);
      });
    });
  });

  scenarioTest("D5 mid-week not_before is refused at mint", async () => {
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
          expires_at: soonMcpExpiresAt(),
          allowed_metrics: ["heart_rate"],
          // Wednesday of 2024-W45 — would peel Mon/Tue under a 5-point threshold.
          not_before: "2024-11-06T00:00:00Z",
        },
        "mid-week-not-before.json",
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
      assertNotEqual(minted.code, 0, "mid-week not_before must be refused at mint");
      assertEqual(
        (minted.stderr + minted.stdout).includes("invalid MCP policy"),
        true,
        "mint error names invalid MCP policy",
      );
      assertEqual(
        (minted.stderr + minted.stdout).includes("2024-11-11T00:00:00.000Z"),
        true,
        "mint error proposes the next Monday ISO",
      );
      assertEqual(
        (minted.stderr + minted.stdout).includes("2024-11-04T00:00:00.000Z"),
        false,
        "mint error must not propose the previous Monday",
      );

      const monday = await mintWeekToken(session, {
        not_before: "2024-11-04T00:00:00Z",
      });
      assertEqual(typeof monday.token, "string", "Monday midnight not_before mints");
    });
  });
});
