import {
  CANARY_IBAN,
  CANARY_RAW_NOTES,
  CANARY_SECRET,
  FINANCE_TOOL,
  HEALTH_TOOL,
  TEST_MASTER_PASSPHRASE,
  WITNESS_EXPECTED_AGGREGATE,
  assertCallOk,
  assertDefined,
  assertExactAggregate,
  assertLessThan,
  assertNoCanaryLeaks,
  assertNotIncludes,
  callToolCaptured,
  describe,
  expectAuditChainValid,
  expectOpaqueDenial,
  financeEventWithIban,
  ingestEvent,
  mintDomainIngestToken,
  mintHealthAggregateToken,
  parseAggregatePayload,
  scenarioTest,
  withMcpSession,
  withVaultSession,
  witnessHealthEvents,
} from "../lib/scenario.js";

describe("Scenario C — output canaries", () => {
  scenarioTest(
    "C1 after successful ingest+MCP, no canaries/tokens/passphrase in any output channel",
    async () => {
      await withVaultSession(async (session) => {
        const healthIngest = await mintDomainIngestToken(session, "health", "source-x");
        const financeIngest = await mintDomainIngestToken(session, "finance", "source-bank");
        const httpChunks: Array<{ where: string; text: string }> = [];

        for (const ev of witnessHealthEvents()) {
          const res = await ingestEvent(session.server.baseUrl, healthIngest.token, ev);
          assertLessThan(res.status, 300, `health ingest status ${res.status}`);
          httpChunks.push({ where: "http.ingest.health", text: res.bodyText });
        }
        const fin = await ingestEvent(
          session.server.baseUrl,
          financeIngest.token,
          financeEventWithIban(),
        );
        assertLessThan(fin.status, 300, `finance ingest status ${fin.status}`);
        httpChunks.push({ where: "http.ingest.finance", text: fin.bodyText });

        const mcpTok = await mintHealthAggregateToken(session);
        await withMcpSession(session, mcpTok.token, async (mcp) => {
          const health = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
          });
          assertCallOk(health);
          httpChunks.push({ where: "mcp.health", text: health.raw });
          // Schema must hold before value checks so canary-in-allowed-field is visible.
          parseAggregatePayload(health.result);

          const denied = await callToolCaptured(mcp, FINANCE_TOOL, {
            metric: "amount_cents",
          });
          expectOpaqueDenial(denied);
          httpChunks.push({ where: "mcp.finance.error", text: denied.raw });
        });

        const audit = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        httpChunks.push({
          where: "audit.entries",
          text: JSON.stringify(audit.entries),
        });

        assertNoCanaryLeaks({
          dataDir: session.ws.dataDir,
          tokens: session.tokens,
          chunks: [
            { where: "server.stdout", text: session.server.stdout },
            { where: "server.stderr", text: session.server.stderr },
            ...httpChunks,
          ],
        });

        const blob = [
          session.server.stdout,
          session.server.stderr,
          ...httpChunks.map((c) => c.text),
        ].join("\0");
        assertNotIncludes(blob, CANARY_SECRET);
        assertNotIncludes(blob, CANARY_IBAN);
        assertNotIncludes(blob, CANARY_RAW_NOTES);
        assertNotIncludes(blob, TEST_MASTER_PASSPHRASE);
        for (const t of session.tokens) {
          assertNotIncludes(blob, t);
        }

        // Exact witness values only after canary channels are clean.
        const healthChunk = httpChunks.find((c) => c.where === "mcp.health");
        assertDefined(healthChunk, "missing mcp.health capture");
        assertExactAggregate(JSON.parse(healthChunk.text), WITNESS_EXPECTED_AGGREGATE);
      });
    },
  );
});
