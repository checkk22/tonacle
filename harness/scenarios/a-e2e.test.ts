import { describe, expect } from "vitest";
import {
  bootVaultSession,
  mintDomainIngestToken,
  mintHealthAggregateToken,
} from "../lib/session.js";
import {
  financeEventWithIban,
  healthEventsWithCanary,
  witnessHealthEvents,
} from "../lib/fixtures.js";
import { ingestEvent } from "../lib/ingest.js";
import {
  assertOpaquePermissionDenied,
  callToolCaptured,
  connectMcp,
  listToolNames,
} from "../lib/mcp.js";
import { revokeToken } from "../lib/cli.js";
import {
  DEFAULT_MIN_BUCKET_SIZE,
  FINANCE_TOOL,
  HEALTH_TOOL,
  WITNESS_EXPECTED_AGGREGATE,
} from "../lib/contract.js";
import { assertNoCanaryLeaks } from "../lib/canary.js";
import { assertExactAggregate } from "../lib/aggregate.js";
import { expectAuditChainValid, countDecisions } from "../lib/audit.js";
import { scenarioTest } from "../lib/scenario-test.js";

/**
 * Scenario A — end-to-end (ingest + MCP witness). Former A1 is folded in so a
 * 2xx ingest without durable storage cannot pass alone.
 */
describe("Scenario A — end-to-end vault gate", () => {
  scenarioTest(
    "A e2e: ingest health+finance, MCP aggregate_only, opaque deny, audit allow+deny, revoke",
    async () => {
      const session = await bootVaultSession();
      const leakChunks: Array<{ where: string; text: string }> = [];
      try {
        const healthIngest = await mintDomainIngestToken(session, "health", "source-x");
        const financeIngest = await mintDomainIngestToken(session, "finance", "source-bank");

        const healthEvents =
          DEFAULT_MIN_BUCKET_SIZE === witnessHealthEvents().length
            ? witnessHealthEvents()
            : healthEventsWithCanary(DEFAULT_MIN_BUCKET_SIZE);
        for (const ev of healthEvents) {
          const res = await ingestEvent(session.server.baseUrl, healthIngest.token, ev);
          expect(res.status).toBeLessThan(300);
          leakChunks.push({ where: "ingest.http", text: res.bodyText });
        }
        const fin = await ingestEvent(
          session.server.baseUrl,
          financeIngest.token,
          financeEventWithIban(),
        );
        expect(fin.status).toBeLessThan(300);
        leakChunks.push({ where: "ingest.finance", text: fin.bodyText });

        const before = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });

        const mcpToken = await mintHealthAggregateToken(session);
        const mcp = await connectMcp(session.server.baseUrl, mcpToken.token);
        try {
          const names = await listToolNames(mcp.client);
          expect(names.some((n) => n.toLowerCase().includes("finance"))).toBe(false);
          expect(names).toContain(HEALTH_TOOL);

          const healthCall = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
          });
          expect(healthCall.ok).toBe(true);
          if (healthCall.ok) {
            assertExactAggregate(healthCall.result, WITNESS_EXPECTED_AGGREGATE);
            expect(healthCall.raw.includes("raw_notes")).toBe(false);
            expect(healthCall.raw.includes("iban")).toBe(false);
          }

          const deniesBefore = countDecisions(before.entries, "deny");
          const financeCall = await callToolCaptured(mcp, FINANCE_TOOL, {
            metric: "amount_cents",
          });
          expect(financeCall.ok).toBe(false);
          if (!financeCall.ok) {
            assertOpaquePermissionDenied(financeCall.error, financeCall.rawHttpBody);
            leakChunks.push({ where: "mcp.finance.error", text: financeCall.raw });
          }

          const afterDeny = await expectAuditChainValid({
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
          });
          expect(countDecisions(afterDeny.entries, "deny")).toBe(deniesBefore + 1);
          expect(countDecisions(afterDeny.entries, "allow")).toBeGreaterThan(0);
          for (const e of afterDeny.entries) {
            expect(["allow", "deny"]).toContain(e.decision);
            expect(typeof e.token_id).toBe("string");
            expect(typeof e.ts).toBe("string");
          }

          const revoked = await revokeToken({
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
            tokenId: mcpToken.token_id,
          });
          expect(revoked.code).toBe(0);

          const after = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
          });
          expect(after.ok).toBe(false);
          if (!after.ok) {
            assertOpaquePermissionDenied(after.error, after.rawHttpBody);
            leakChunks.push({ where: "mcp.revoked.error", text: after.raw });
          }
        } finally {
          await mcp.close();
        }

        assertNoCanaryLeaks({
          dataDir: session.ws.dataDir,
          tokens: session.tokens,
          chunks: [
            { where: "server.stdout", text: session.server.stdout },
            { where: "server.stderr", text: session.server.stderr },
            ...leakChunks,
          ],
        });
      } finally {
        await session.stop();
      }
    },
  );
});
