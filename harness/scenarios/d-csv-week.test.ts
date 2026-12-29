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
  callToolCaptured,
  csvLines,
  currentWeekCsvLines,
  describe,
  expectAuditChainValid,
  expectOpaqueDenial,
  importHealthCsv,
  mintHealthAggregateToken,
  mintWeekToken,
  scenarioTest,
  withMcpSession,
  withVaultSession,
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

  scenarioTest("D2 open and undersized weeks are omitted; sensitivity then stride per week", async () => {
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

        // Imported as public: raised to the health floor. The backdated 6th point waits for a full stride.
        const six = [...W45, ...csvLines("2024-11-04T07:00:00Z", [500])];
        assertImportCounts(await importHealthCsv(session, six, "public"), 6, 0);
        const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(call);
        assertExactWeekSeries(call.result, EXPECTED.slice(0, 1));
      });
      for (const token of [capped.token, coarse.token]) {
        await withMcpSession(session, token, async (mcp) => {
          expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
        });
      }
    });
  });
});
