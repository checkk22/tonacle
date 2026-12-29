import {
  DEFAULT_MIN_BUCKET_SIZE,
  FINANCE_TOOL,
  HEALTH_TOOL,
  WITNESS_EXPECTED_AGGREGATE,
  assertCallOk,
  assertEqual,
  assertExactAggregate,
  assertFalse,
  assertGreaterThan,
  assertIncludes,
  assertLessThan,
  assertNoCanaryLeaks,
  assertNotIncludes,
  assertOneOf,
  assertTypeof,
  callToolCaptured,
  countDecisions,
  describe,
  expectAuditChainValid,
  expectOpaqueDenial,
  financeEventWithIban,
  healthEventsWithCanary,
  ingestEvent,
  listToolNames,
  mintDomainIngestToken,
  mintHealthAggregateToken,
  revokeToken,
  scenarioTest,
  withMcpSession,
  withVaultSession,
  witnessHealthEvents,
} from "../lib/scenario.js";

/**
 * Scenario A — end-to-end (ingest + MCP witness). Former A1 is folded in so a
 * 2xx ingest without durable storage cannot pass alone.
 */
describe("Scenario A — end-to-end vault gate", () => {
  scenarioTest(
    "A e2e: ingest health+finance, MCP aggregate_only, opaque deny, audit allow+deny, revoke",
    async () => {
      await withVaultSession(async (session) => {
        const leakChunks: Array<{ where: string; text: string }> = [];
        const healthIngest = await mintDomainIngestToken(session, "health", "source-x");
        const financeIngest = await mintDomainIngestToken(session, "finance", "source-bank");

        const healthEvents =
          DEFAULT_MIN_BUCKET_SIZE === witnessHealthEvents().length
            ? witnessHealthEvents()
            : healthEventsWithCanary(DEFAULT_MIN_BUCKET_SIZE);
        for (const ev of healthEvents) {
          const res = await ingestEvent(session.server.baseUrl, healthIngest.token, ev);
          assertLessThan(res.status, 300, `health ingest status ${res.status}`);
          leakChunks.push({ where: "ingest.http", text: res.bodyText });
        }
        const fin = await ingestEvent(
          session.server.baseUrl,
          financeIngest.token,
          financeEventWithIban(),
        );
        assertLessThan(fin.status, 300, `finance ingest status ${fin.status}`);
        leakChunks.push({ where: "ingest.finance", text: fin.bodyText });

        const before = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });

        const mcpToken = await mintHealthAggregateToken(session);
        await withMcpSession(session, mcpToken.token, async (mcp) => {
          const names = await listToolNames(mcp.client);
          assertFalse(
            names.some((n) => n.toLowerCase().includes("finance")),
            "tools/list must not expose a finance tool to a health token",
          );
          assertIncludes(names, HEALTH_TOOL);

          const healthCall = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
          });
          assertCallOk(healthCall);
          assertExactAggregate(healthCall.result, WITNESS_EXPECTED_AGGREGATE);
          assertNotIncludes(healthCall.raw, "raw_notes");
          assertNotIncludes(healthCall.raw, "iban");

          const deniesBefore = countDecisions(before.entries, "deny");
          const financeCall = await callToolCaptured(mcp, FINANCE_TOOL, {
            metric: "amount_cents",
          });
          expectOpaqueDenial(financeCall);
          leakChunks.push({ where: "mcp.finance.error", text: financeCall.raw });

          const afterDeny = await expectAuditChainValid({
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
          });
          assertEqual(countDecisions(afterDeny.entries, "deny"), deniesBefore + 1);
          assertGreaterThan(countDecisions(afterDeny.entries, "allow"), 0);
          for (const e of afterDeny.entries) {
            assertOneOf(e.decision, ["allow", "deny"]);
            assertTypeof(e.token_id, "string");
            assertTypeof(e.ts, "string");
          }

          const revoked = await revokeToken({
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
            tokenId: mcpToken.token_id,
          });
          assertEqual(revoked.code, 0, "revoke-token must exit 0");

          const after = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
          });
          expectOpaqueDenial(after);
          leakChunks.push({ where: "mcp.revoked.error", text: after.raw });
        });

        assertNoCanaryLeaks({
          dataDir: session.ws.dataDir,
          tokens: session.tokens,
          chunks: [
            { where: "server.stdout", text: session.server.stdout },
            { where: "server.stderr", text: session.server.stderr },
            ...leakChunks,
          ],
        });
      });
    },
  );
});
