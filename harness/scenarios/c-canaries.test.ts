import { describe, expect } from "vitest";
import {
  bootVaultSession,
  mintDomainIngestToken,
  mintHealthAggregateToken,
} from "../lib/session.js";
import { financeEventWithIban, witnessHealthEvents } from "../lib/fixtures.js";
import { ingestEvent } from "../lib/ingest.js";
import {
  assertOpaquePermissionDenied,
  callToolCaptured,
  connectMcp,
} from "../lib/mcp.js";
import {
  CANARY_IBAN,
  CANARY_RAW_NOTES,
  CANARY_SECRET,
  FINANCE_TOOL,
  HEALTH_TOOL,
  TEST_MASTER_PASSPHRASE,
  WITNESS_EXPECTED_AGGREGATE,
} from "../lib/contract.js";
import { findCanaryLeaks } from "../lib/canary.js";
import { assertExactAggregate, parseAggregatePayload } from "../lib/aggregate.js";
import { expectAuditChainValid } from "../lib/audit.js";
import { scenarioTest } from "../lib/scenario-test.js";

describe("Scenario C — output canaries", () => {
  scenarioTest(
    "C1 after successful ingest+MCP, no canaries/tokens/passphrase in any output channel",
    async () => {
      const session = await bootVaultSession();
      try {
        const healthIngest = await mintDomainIngestToken(session, "health", "source-x");
        const financeIngest = await mintDomainIngestToken(session, "finance", "source-bank");
        const httpChunks: Array<{ where: string; text: string }> = [];

        for (const ev of witnessHealthEvents()) {
          const res = await ingestEvent(session.server.baseUrl, healthIngest.token, ev);
          expect(res.status).toBeLessThan(300);
          httpChunks.push({ where: "http.ingest.health", text: res.bodyText });
        }
        const fin = await ingestEvent(
          session.server.baseUrl,
          financeIngest.token,
          financeEventWithIban(),
        );
        expect(fin.status).toBeLessThan(300);
        httpChunks.push({ where: "http.ingest.finance", text: fin.bodyText });

        const mcpTok = await mintHealthAggregateToken(session);
        const mcp = await connectMcp(session.server.baseUrl, mcpTok.token);
        try {
          const health = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
          });
          expect(health.ok).toBe(true);
          httpChunks.push({ where: "mcp.health", text: health.raw });
          // Schema must hold before value checks so canary-in-allowed-field is visible.
          if (health.ok) parseAggregatePayload(health.result);

          const denied = await callToolCaptured(mcp, FINANCE_TOOL, {
            metric: "amount_cents",
          });
          expect(denied.ok).toBe(false);
          if (!denied.ok) assertOpaquePermissionDenied(denied.error, denied.rawHttpBody);
          httpChunks.push({ where: "mcp.finance.error", text: denied.raw });
        } finally {
          await mcp.close();
        }

        const audit = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        httpChunks.push({
          where: "audit.entries",
          text: JSON.stringify(audit.entries),
        });

        const hits = findCanaryLeaks({
          dataDir: session.ws.dataDir,
          tokens: session.tokens,
          chunks: [
            { where: "server.stdout", text: session.server.stdout },
            { where: "server.stderr", text: session.server.stderr },
            ...httpChunks,
          ],
        });
        expect(hits, `leaks: ${JSON.stringify(hits)}`).toEqual([]);

        const blob = [
          session.server.stdout,
          session.server.stderr,
          ...httpChunks.map((c) => c.text),
        ].join("\0");
        expect(blob.includes(CANARY_SECRET)).toBe(false);
        expect(blob.includes(CANARY_IBAN)).toBe(false);
        expect(blob.includes(CANARY_RAW_NOTES)).toBe(false);
        expect(blob.includes(TEST_MASTER_PASSPHRASE)).toBe(false);
        for (const t of session.tokens) {
          expect(blob.includes(t)).toBe(false);
        }

        // Exact witness values only after canary channels are clean.
        const healthChunk = httpChunks.find((c) => c.where === "mcp.health");
        if (!healthChunk) throw new Error("missing mcp.health capture");
        assertExactAggregate(JSON.parse(healthChunk.text), WITNESS_EXPECTED_AGGREGATE);
      } finally {
        await session.stop();
      }
    },
  );
});
