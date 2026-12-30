import {
  APPLE_HEALTH_AUDIT_TOKEN_ID,
  HEALTH_TOOL,
  appleHealthXmlHeader,
  assertLastAppleHealthAuditDecision,
  assertAppleHealthDuplicates,
  assertAppleHealthImportConflict,
  assertAppleHealthImportFailed,
  assertAppleHealthImportRejected,
  assertPreNormalizationVaultRefused,
  assertAppleHealthImported,
  assertAppleHealthReplaced,
  assertAppleHealthReport,
  assertAppleHealthStaleSkipped,
  assertCallOk,
  assertEqual,
  assertExactWeekSeries,
  assertImportSourceRejected,
  callToolCaptured,
  describe,
  emptyExcludedDays,
  expectAuditChainValid,
  expectOpaqueDenial,
  importAppleHealthExport,
  importHealthCsv,
  mintWeekToken,
  plantNonCanonicalIngestToken,
  plantRawAppleHealthMetric,
  scenarioTest,
  withAuditWritesBlocked,
  withMcpSession,
  withVaultSession,
  writeAppleHealthDailySteps,
  writeAppleHealthHeartRateConflict,
  writeAppleHealthRawXml,
  writeSyntheticAppleHealth,
  writeSyntheticAppleHealthDedupe,
  verifyAudit,
} from "../lib/scenario.js";

const HR = { metric: "heart_rate" };
const STEPS = { metric: "steps" };
const SLEEP = { metric: "sleep_minutes" };
const ENERGY = { metric: "active_energy" };
const VO2 = { metric: "vo2_max" };
const EXPECTED_WEEK = [{ count: 5, avg: 80, bucket: "2024-W45" }];
/** Watch days 5000 + Garmin day 6000 → (3×5000 + 6000 + 5000) / 5. */
const EXPECTED_STEPS = [{ count: 5, avg: 5200, bucket: "2024-W45" }];
const EXPECTED_SLEEP = [{ count: 5, avg: 480, bucket: "2024-W45" }];
const EXPECTED_ENERGY = [{ count: 5, avg: 400, bucket: "2024-W45" }];
const EXPECTED_VO2 = [{ count: 5, avg: 42, bucket: "2024-W45" }];
const RAW_STEPS_WEEK = [{ count: 5, avg: 999, bucket: "2024-W45" }];

const FIRST_REPORT = {
  read: 7,
  imported: 6,
  duplicates: 0,
  ignored_by_type: { HKQuantityTypeIdentifierFlightsClimbed: 1 },
  rejected_by_reason: {},
  excluded_frozen: 0,
  deduped: 0,
  replaced: 0,
  stale_export_skipped: 0,
  manual_point_kept: 0,
  forced_older: 0,
  partial_day_excluded: 0,
  excluded_days: emptyExcludedDays(),
};

const REIMPORT_REPORT = {
  read: 7,
  imported: 0,
  duplicates: 6,
  ignored_by_type: { HKQuantityTypeIdentifierFlightsClimbed: 1 },
  rejected_by_reason: {},
  excluded_frozen: 0,
  deduped: 0,
  replaced: 0,
  stale_export_skipped: 0,
  manual_point_kept: 0,
  forced_older: 0,
  partial_day_excluded: 0,
  excluded_days: emptyExcludedDays(),
};

const DEDUPE_REPORT = {
  read: 35,
  imported: 20,
  duplicates: 0,
  ignored_by_type: { HKCategoryTypeIdentifierSleepAnalysis: 1 },
  rejected_by_reason: {},
  excluded_frozen: 0,
  deduped: 7,
  replaced: 0,
  stale_export_skipped: 0,
  manual_point_kept: 0,
  forced_older: 0,
  partial_day_excluded: 1,
  excluded_days: {
    stale_export_skipped: 0,
    manual_point_kept: 0,
    partial_day_excluded: 1,
    excluded_frozen: 0,
    forced_older: 0,
  },
};

describe("Scenario E — Apple Health import and restricted week aggregate", () => {
  scenarioTest(
    "E1 synthetic export, week aggregate allowlist, opaque deny, audit, idempotence",
    async () => {
      await withVaultSession(async (session) => {
        const file = writeSyntheticAppleHealth(session);
        assertAppleHealthReport(await importAppleHealthExport(session, file), FIRST_REPORT);

        // Before any week freeze: point metrics must refuse value conflicts (R2).
        // Mutant replace-point would succeed here; after MCP freeze even the mutant denies.
        assertAppleHealthImportConflict(
          await importAppleHealthExport(session, writeAppleHealthHeartRateConflict(session)),
        );

        // Monday 00:00 UTC (W45 start) — mid-week not_before is refused at mint.
        const week = await mintWeekToken(session, {
          allowed_metrics: ["heart_rate"],
          not_before: "2024-11-04T00:00:00.000Z",
        });
        await withMcpSession(session, week.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, HR);
          assertCallOk(call);
          assertExactWeekSeries(call.result, EXPECTED_WEEK);
          expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, STEPS));
        });

        assertAppleHealthReport(await importAppleHealthExport(session, file), REIMPORT_REPORT);

        const audit = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        const decisions = audit.entries
          .filter((e) => e.token_id === APPLE_HEALTH_AUDIT_TOKEN_ID)
          .map((e) => e.decision)
          .join(",");
        assertEqual(decisions, "allow,deny,allow", "apple-health import audit");
      });
    },
  );

  scenarioTest(
    "E2 Watch/iPhone/Garmin dedupe, midnight sleep, partial export day, VO2 and energy",
    async () => {
      await withVaultSession(async (session) => {
        const file = writeSyntheticAppleHealthDedupe(session);
        const imported = await importAppleHealthExport(session, file);
        // Week series before the report so skip-dedupe / demote-wearable mutants
        // fail on the published average, not on the deduped counter.
        assertAppleHealthImported(imported);

        const stepsTok = await mintWeekToken(session, {
          allowed_metrics: ["steps"],
          not_before: "2024-11-04T00:00:00.000Z",
        });
        await withMcpSession(session, stepsTok.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, STEPS);
          assertCallOk(call);
          assertExactWeekSeries(call.result, EXPECTED_STEPS);
        });

        const sleepTok = await mintWeekToken(session, {
          allowed_metrics: ["sleep_minutes"],
          not_before: "2024-11-04T00:00:00.000Z",
        });
        await withMcpSession(session, sleepTok.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, SLEEP);
          assertCallOk(call);
          assertExactWeekSeries(call.result, EXPECTED_SLEEP);
        });

        const energyTok = await mintWeekToken(session, {
          allowed_metrics: ["active_energy"],
          not_before: "2024-11-04T00:00:00.000Z",
        });
        await withMcpSession(session, energyTok.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, ENERGY);
          assertCallOk(call);
          assertExactWeekSeries(call.result, EXPECTED_ENERGY);
        });

        const vo2Tok = await mintWeekToken(session, {
          allowed_metrics: ["vo2_max"],
          not_before: "2024-11-04T00:00:00.000Z",
        });
        await withMcpSession(session, vo2Tok.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, VO2);
          assertCallOk(call);
          assertExactWeekSeries(call.result, EXPECTED_VO2);
          expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, STEPS));
        });

        assertAppleHealthReport(imported, DEDUPE_REPORT);
      });
    },
  );

  scenarioTest(
    "E3 raw apple-health points stay; reserved CSV sources are refused after normalize",
    async () => {
      await withVaultSession(async (session) => {
        const raw = ["2024-11-04T12:00:00.000Z,steps,999"];
        assertImportSourceRejected(
          await importHealthCsv(session, raw, "secret", "apple-health"),
          'source "apple-health" is reserved',
        );
        assertImportSourceRejected(
          await importHealthCsv(session, raw, "secret", "Apple-Health"),
          'source "apple-health" is reserved',
        );
        assertImportSourceRejected(
          await importHealthCsv(session, raw, "secret", "apple-health "),
          'source "apple-health" is reserved',
        );
        assertImportSourceRejected(
          await importHealthCsv(session, raw, "secret", "аpple-health"),
          "invalid --source",
        );
        assertImportSourceRejected(
          await importHealthCsv(session, raw, "secret", "apple\u2011health"),
          "invalid --source",
        );
        assertImportSourceRejected(
          await importHealthCsv(session, raw, "secret", "apple_health"),
          'source "apple-health" is reserved',
        );
        assertImportSourceRejected(
          await importHealthCsv(session, raw, "secret", "apple.health"),
          'source "apple-health" is reserved',
        );
        assertImportSourceRejected(
          await importHealthCsv(session, raw, "secret", "applehealth"),
          'source "apple-health" is reserved',
        );

        plantRawAppleHealthMetric(session, "steps", "2024-11-04T12:00:00.000Z", 999);
        plantRawAppleHealthMetric(session, "steps", "2024-11-05T12:00:00.000Z", 999);
        plantRawAppleHealthMetric(session, "steps", "2024-11-06T12:00:00.000Z", 999);
        plantRawAppleHealthMetric(session, "steps", "2024-11-07T12:00:00.000Z", 999);
        plantRawAppleHealthMetric(session, "steps", "2024-11-08T12:00:00.000Z", 999);

        const header = appleHealthXmlHeader();
        const file = writeAppleHealthRawXml(
          session,
          "export-raw-keep.xml",
          `${header}
<HealthData locale="en_US">
  <ExportDate value="2024-11-10 12:00:00 +0000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" endDate="2024-11-04 10:00:00 +0000" value="1000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-05 10:00:00 +0000" endDate="2024-11-05 10:00:00 +0000" value="1000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-06 10:00:00 +0000" endDate="2024-11-06 10:00:00 +0000" value="1000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-07 10:00:00 +0000" endDate="2024-11-07 10:00:00 +0000" value="1000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-08 10:00:00 +0000" endDate="2024-11-08 10:00:00 +0000" value="1000"/>
</HealthData>
`,
        );
        const kept = await importAppleHealthExport(session, file);
        assertAppleHealthImported(kept);

        const stepsTok = await mintWeekToken(session, {
          allowed_metrics: ["steps"],
          not_before: "2024-11-04T00:00:00.000Z",
        });
        await withMcpSession(session, stepsTok.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, STEPS);
          assertCallOk(call);
          assertExactWeekSeries(call.result, RAW_STEPS_WEEK);
        });
      });
    },
  );

  scenarioTest(
    "E4 newer same-value export advances provenance; audit failure rolls back replace",
    async () => {
      await withVaultSession(async (session) => {
        const first = writeAppleHealthDailySteps(session, {
          fileName: "steps-20.xml",
          localDay: "2024-11-04",
          value: 1000,
          exportDate: "2024-11-20 12:00:00 +0000",
        });
        assertAppleHealthImported(await importAppleHealthExport(session, first));

        const sameNewer = writeAppleHealthDailySteps(session, {
          fileName: "steps-25.xml",
          localDay: "2024-11-04",
          value: 1000,
          exportDate: "2024-11-25 12:00:00 +0000",
        });
        const dup = await importAppleHealthExport(session, sameNewer);
        assertAppleHealthDuplicates(dup, 1);

        const intermediate = writeAppleHealthDailySteps(session, {
          fileName: "steps-22.xml",
          localDay: "2024-11-04",
          value: 800,
          exportDate: "2024-11-22 12:00:00 +0000",
        });
        const stale = await importAppleHealthExport(session, intermediate);
        assertAppleHealthStaleSkipped(stale, 1);
        assertAppleHealthReplaced(stale, 0);

        const richer = writeAppleHealthDailySteps(session, {
          fileName: "steps-26.xml",
          localDay: "2024-11-04",
          value: 800,
          exportDate: "2024-11-26 12:00:00 +0000",
        });
        await withAuditWritesBlocked(session, async () => {
          assertAppleHealthImportFailed(await importAppleHealthExport(session, richer));
        });

        const again = writeAppleHealthDailySteps(session, {
          fileName: "steps-27.xml",
          localDay: "2024-11-04",
          value: 1000,
          exportDate: "2024-11-27 12:00:00 +0000",
        });
        const after = await importAppleHealthExport(session, again);
        assertAppleHealthDuplicates(after, 1);
        assertAppleHealthReplaced(after, 0);

        const future = writeAppleHealthRawXml(
          session,
          "export-2099.xml",
          `${appleHealthXmlHeader()}
<HealthData locale="en_US">
  <ExportDate value="2099-01-01 00:00:00 +0000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="1"/>
</HealthData>
`,
        );
        assertAppleHealthImportRejected(
          await importAppleHealthExport(session, future),
          "ExportDate is in the future: export 2099-01-01 00:00:00 +0000, server ",
        );

        const audit = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        assertLastAppleHealthAuditDecision(audit.entries, "deny");

        const lower = writeAppleHealthRawXml(
          session,
          "export-lower-date.xml",
          `${appleHealthXmlHeader()}
<HealthData locale="en_US">
  <exportdate value="2024-11-10 12:00:00 +0000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="1"/>
</HealthData>
`,
        );
        assertAppleHealthImportRejected(
          await importAppleHealthExport(session, lower),
          "ExportDate tag case is invalid",
        );
      });
    },
  );

  scenarioTest(
    "E5 non-canonical stored source refuses vault open",
    async () => {
      await withVaultSession(async (session) => {
        plantNonCanonicalIngestToken(session);
        assertPreNormalizationVaultRefused(
          await verifyAudit({
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
          }),
        );
      });
    },
  );
});
