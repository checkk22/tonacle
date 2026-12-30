import {
  APPLE_HEALTH_AUDIT_TOKEN_ID,
  HEALTH_TOOL,
  assertAppleHealthReport,
  assertCallOk,
  assertEqual,
  assertExactWeekSeries,
  callToolCaptured,
  describe,
  expectAuditChainValid,
  expectOpaqueDenial,
  importAppleHealthExport,
  mintWeekToken,
  scenarioTest,
  withMcpSession,
  withVaultSession,
  writeSyntheticAppleHealth,
} from "../lib/scenario.js";

const HR = { metric: "heart_rate" };
const STEPS = { metric: "steps" };
const EXPECTED_WEEK = [{ count: 5, avg: 80, bucket: "2024-W45" }];

const FIRST_REPORT = {
  read: 7,
  imported: 6,
  duplicates: 0,
  ignored_by_type: { HKQuantityTypeIdentifierFlightsClimbed: 1 },
  rejected_by_reason: {},
  excluded_frozen: 0,
};

const REIMPORT_REPORT = {
  read: 7,
  imported: 0,
  duplicates: 6,
  ignored_by_type: { HKQuantityTypeIdentifierFlightsClimbed: 1 },
  rejected_by_reason: {},
  excluded_frozen: 0,
};

describe("Scenario E — Apple Health import and restricted week aggregate", () => {
  scenarioTest(
    "E1 synthetic export, week aggregate allowlist, opaque deny, audit, idempotence",
    async () => {
      await withVaultSession(async (session) => {
        const file = writeSyntheticAppleHealth(session);
        assertAppleHealthReport(await importAppleHealthExport(session, file), FIRST_REPORT);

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
        assertEqual(decisions, "allow,allow", "apple-health import audit");
      });
    },
  );
});
