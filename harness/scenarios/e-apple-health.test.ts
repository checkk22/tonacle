import {
  APPLE_HEALTH_AUDIT_TOKEN_ID,
  HEALTH_TOOL,
  assertAppleHealthImportConflict,
  assertAppleHealthImported,
  assertAppleHealthReport,
  assertCallOk,
  assertEqual,
  assertExactWeekSeries,
  assertImportCounts,
  callToolCaptured,
  describe,
  expectAuditChainValid,
  expectOpaqueDenial,
  importAppleHealthExport,
  importHealthCsv,
  mintWeekToken,
  scenarioTest,
  withMcpSession,
  withVaultSession,
  writeAppleHealthHeartRateConflict,
  writeSyntheticAppleHealth,
  writeSyntheticAppleHealthDedupe,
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
  partial_day_excluded: 0,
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
  partial_day_excluded: 0,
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
  partial_day_excluded: 1,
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
    "E3 raw CSV steps are never replaced by Apple Health derived totals",
    async () => {
      await withVaultSession(async (session) => {
        const raw = ["2024-11-04T12:00:00.000Z,steps,999"];
        // Same import key as the synthetic export's noon-UTC steps total.
        assertImportCounts(await importHealthCsv(session, raw, "secret", "montre"), 1, 0);
        assertAppleHealthImportConflict(
          await importAppleHealthExport(session, writeSyntheticAppleHealth(session), "montre"),
        );
        // Raw point intact: same CSV line skips (a replace mutant would conflict here).
        assertImportCounts(await importHealthCsv(session, raw, "secret", "montre"), 0, 1);
      });
    },
  );
});
