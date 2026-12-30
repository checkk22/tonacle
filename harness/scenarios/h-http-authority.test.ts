import {
  assertEqual,
  assertLessThan,
  assertMcpAuthorityTable,
  callToolCaptured,
  describe,
  HEALTH_TOOL,
  ingestEvent,
  mintDomainIngestToken,
  mintHealthAggregateToken,
  scenarioTest,
  withMcpSession,
  withVaultSession,
  witnessHealthEvents,
} from "../lib/scenario.js";

/**
 * Scenario H — Host/Origin allowlist on /mcp (DNS rebinding).
 * Authorities are exactly 127.0.0.1:<port> and localhost:<port> — no wildcards.
 * Denial table + accepted Host; mutant accept-any-host must die on Host evil.test.
 * (Letter H: G1–G6 are MCP token access periods from #26.)
 */
describe("Scenario H — HTTP Host/Origin allowlist", () => {
  scenarioTest(
    "H1 Host/Origin allowlist table on /mcp: denials 403 FORBIDDEN; good Host accepted",
    async () => {
      await withVaultSession(async (session) => {
        const port = session.server.port;
        const ingest = await mintDomainIngestToken(session, "health", "source-x");
        for (const ev of witnessHealthEvents()) {
          const res = await ingestEvent(session.server.baseUrl, ingest.token, ev);
          assertLessThan(res.status, 300, "seed ingest");
        }
        const mcp = await mintHealthAggregateToken(session);
        await assertMcpAuthorityTable(port, {
          mcpToken: mcp.token,
          assertEqual: assertEqual,
        });
        await withMcpSession(session, mcp.token, async (client) => {
          const call = await callToolCaptured(client, HEALTH_TOOL, { metric: "heart_rate" });
          assertEqual(call.ok, true, "MCP with correct Host must succeed");
        });
      });
    },
  );
});
