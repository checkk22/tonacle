import {
  HEALTH_TOOL,
  IMPORT_AUDIT_TOKEN_ID,
  assertAtLeast,
  assertCallOk,
  assertEqual,
  assertExactWeekSeries,
  assertExcludes,
  assertNotEqual,
  callToolCaptured,
  currentWeekHeartRateRows,
  describe,
  expectAuditChainValid,
  expectOpaqueDenial,
  importCsv,
  mintHealthAggregateToken,
  scenarioTest,
  withMcpSession,
  withVaultSession,
  writeCsvFile,
  writeMetricCsv,
} from "../lib/scenario.js";

const CSV_SOURCE = "csv-watch";
const CSV_CANARY = "CSV_CELL_CANARY_9f3a7c21";

const WEEK_45_ROWS = [
  { occurred_at: "2024-11-04T08:00:00Z", metric: "heart_rate", value: 62 },
  { occurred_at: "2024-11-04T12:00:00Z", metric: "heart_rate", value: 68 },
  { occurred_at: "2024-11-05T08:00:00Z", metric: "heart_rate", value: 70 },
  { occurred_at: "2024-11-06T08:00:00Z", metric: "heart_rate", value: 72 },
  { occurred_at: "2024-11-07T08:00:00Z", metric: "heart_rate", value: 74 },
];

const WEEK_46_ROWS = [
  { occurred_at: "2024-11-11T08:00:00Z", metric: "heart_rate", value: 80 },
  { occurred_at: "2024-11-11T14:00:00Z", metric: "heart_rate", value: 82 },
  { occurred_at: "2024-11-12T08:00:00Z", metric: "heart_rate", value: 84 },
  { occurred_at: "2024-11-13T08:00:00Z", metric: "heart_rate", value: 86 },
  { occurred_at: "2024-11-14T08:00:00Z", metric: "heart_rate", value: 88 },
];

const EXPECTED_WEEKS = [
  { count: 5, avg: 69.2, bucket: "2024-W45" },
  { count: 5, avg: 84, bucket: "2024-W46" },
];

describe("Scenario D — CSV import and week aggregates", () => {
  scenarioTest(
    "D csv import while serving, week series, skip/conflict, current week, opaque extras, audit",
    async () => {
      await withVaultSession(async (session) => {
        const csvPath = writeMetricCsv(
          session.ws.root,
          [...WEEK_45_ROWS, ...WEEK_46_ROWS],
          "heart-rate-weeks.csv",
        );

        const imported = await importCsv({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          domain: "health",
          source: CSV_SOURCE,
          sensitivity: "secret",
          file: csvPath,
        });
        assertEqual(imported.code, 0, "import-csv while serve is running");
        const first = JSON.parse(imported.stdout);
        assertEqual(first.imported, 10);
        assertEqual(first.skipped, 0);

        const weekTok = await mintHealthAggregateToken(session, {
          granularity: "week",
        });
        await withMcpSession(session, weekTok.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
          });
          assertCallOk(call);
          assertExactWeekSeries(call.result, EXPECTED_WEEKS);

          const extraPeriod = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
            period: "week",
          });
          expectOpaqueDenial(extraPeriod);

          const extraGranularity = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
            granularity: "week",
          });
          expectOpaqueDenial(extraGranularity);

          const extraSince = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
            since: "2024-01-01T00:00:00Z",
          });
          expectOpaqueDenial(extraSince);
        });

        const again = await importCsv({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          domain: "health",
          source: CSV_SOURCE,
          sensitivity: "secret",
          file: csvPath,
        });
        assertEqual(again.code, 0, "re-import same file");
        const second = JSON.parse(again.stdout);
        assertEqual(second.imported, 0);
        assertEqual(second.skipped, 10);

        const badPath = writeCsvFile(
          session.ws.root,
          `occurred_at,metric,value\n2024-11-04T08:00:00Z,heart_rate,${CSV_CANARY}\n`,
          "bad-canary.csv",
        );
        const bad = await importCsv({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          domain: "health",
          source: CSV_SOURCE,
          sensitivity: "secret",
          file: badPath,
        });
        assertNotEqual(bad.code, 0, "invalid CSV must fail");
        assertExcludes(bad.stdout, CSV_CANARY);
        assertExcludes(bad.stderr, CSV_CANARY);

        const conflictPath = writeMetricCsv(
          session.ws.root,
          [
            {
              occurred_at: "2024-11-04T08:00:00Z",
              metric: "heart_rate",
              value: 99,
            },
          ],
          "conflict.csv",
        );
        const conflict = await importCsv({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          domain: "health",
          source: CSV_SOURCE,
          sensitivity: "secret",
          file: conflictPath,
        });
        assertNotEqual(conflict.code, 0, "conflicting value must fail");
        assertExcludes(conflict.stdout, "99");
        assertExcludes(conflict.stderr, "99");

        const currentPath = writeMetricCsv(
          session.ws.root,
          currentWeekHeartRateRows(5),
          "current-week.csv",
        );
        const currentImp = await importCsv({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          domain: "health",
          source: CSV_SOURCE,
          sensitivity: "secret",
          file: currentPath,
        });
        assertEqual(currentImp.code, 0, "current-week import");

        const underPath = writeMetricCsv(
          session.ws.root,
          [
            { occurred_at: "2024-11-18T08:00:00Z", metric: "heart_rate", value: 71 },
            { occurred_at: "2024-11-19T08:00:00Z", metric: "heart_rate", value: 73 },
            { occurred_at: "2024-11-20T08:00:00Z", metric: "heart_rate", value: 75 },
          ],
          "under-threshold.csv",
        );
        const underImp = await importCsv({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          domain: "health",
          source: CSV_SOURCE,
          sensitivity: "secret",
          file: underPath,
        });
        assertEqual(underImp.code, 0, "under-threshold week import");

        await withMcpSession(session, weekTok.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
          });
          assertCallOk(call);
          assertExactWeekSeries(call.result, EXPECTED_WEEKS);
        });

        const audit = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        let importAllows = 0;
        for (const entry of audit.entries) {
          if (
            entry.token_id === IMPORT_AUDIT_TOKEN_ID &&
            entry.decision === "allow"
          ) {
            importAllows += 1;
          }
        }
        assertAtLeast(importAllows, 1, "audit must record admin:import-csv allow");
      });
    },
  );
});
