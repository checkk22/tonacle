import { describe, test, expect } from "vitest";
import {
  bootVaultSession,
  mintDomainIngestToken,
  mintHealthAggregateToken,
} from "../lib/session.js";
import {
  financeEventWithIban,
  healthEventsWithCanary,
} from "../lib/fixtures.js";
import { ingestEvent } from "../lib/ingest.js";
import {
  assertOpaquePermissionDenied,
  callToolCaptured,
  connectMcp,
  listToolNames,
} from "../lib/mcp.js";
import { revokeToken, verifyAudit } from "../lib/cli.js";
import { AGGREGATE_FIELDS, DEFAULT_MIN_BUCKET_SIZE } from "../lib/contract.js";
import { assertNoCanaryLeaks } from "../lib/canary.js";
import { withExpectedFailureLog } from "../lib/expect-fail.js";

/**
 * Scenario A — end-to-end proof (expected to fail until the vault exists).
 */
describe("Scenario A — end-to-end vault gate", () => {
  test.fails(
    "A1 ingest ≥ min_bucket_size health events (incl. raw_notes+CANARY) and one finance IBAN event",
    async () =>
      withExpectedFailureLog("A1", async () => {
        const session = await bootVaultSession();
        try {
          const healthIngest = await mintDomainIngestToken(session, "health", "source-x");
          const financeIngest = await mintDomainIngestToken(session, "finance", "source-bank");
          const healthEvents = healthEventsWithCanary(DEFAULT_MIN_BUCKET_SIZE);
          for (const ev of healthEvents) {
            const res = await ingestEvent(session.server.baseUrl, healthIngest.token, ev);
            expect(res.status).toBeLessThan(300);
          }
          const fin = await ingestEvent(
            session.server.baseUrl,
            financeIngest.token,
            financeEventWithIban(),
          );
          expect(fin.status).toBeLessThan(300);
          session.canaryCheck([
            { where: "ingest.health.last", text: "" },
            { where: "ingest.finance", text: fin.bodyText },
          ]);
        } finally {
          await session.stop();
        }
      }),
  );

  test.fails(
    "A2–A5 MCP aggregate_only health, no finance tool, opaque deny, audit allow+deny, revoke sticks",
    async () =>
      withExpectedFailureLog("A2-A5", async () => {
        const session = await bootVaultSession();
        const leakChunks: Array<{ where: string; text: string }> = [];
        try {
          const healthIngest = await mintDomainIngestToken(session, "health", "source-x");
          const financeIngest = await mintDomainIngestToken(session, "finance", "source-bank");
          for (const ev of healthEventsWithCanary(DEFAULT_MIN_BUCKET_SIZE)) {
            const res = await ingestEvent(session.server.baseUrl, healthIngest.token, ev);
            expect(res.status).toBeLessThan(300);
            leakChunks.push({ where: "ingest.http", text: res.bodyText });
          }
          await ingestEvent(
            session.server.baseUrl,
            financeIngest.token,
            financeEventWithIban(),
          );

          const mcpToken = await mintHealthAggregateToken(session);
          const mcp = await connectMcp(session.server.baseUrl, mcpToken.token);
          try {
            const names = await listToolNames(mcp.client);
            expect(names.some((n) => n.toLowerCase().includes("finance"))).toBe(false);

            const healthName =
              names.find((n) => n.includes("health")) ?? "health_aggregate";
            const healthCall = await callToolCaptured(mcp, healthName, {
              metric: "heart_rate",
            });
            expect(healthCall.ok).toBe(true);
            if (healthCall.ok) {
              const text = healthCall.raw;
              for (const field of AGGREGATE_FIELDS) {
                expect(text).toContain(`"${field}"`);
              }
              expect(text.includes("raw_notes")).toBe(false);
              expect(text.includes("iban")).toBe(false);
            }

            const financeCall = await callToolCaptured(mcp, "finance_aggregate", {
              metric: "amount_cents",
            });
            expect(financeCall.ok).toBe(false);
            if (!financeCall.ok) {
              assertOpaquePermissionDenied(financeCall.error);
              leakChunks.push({ where: "mcp.finance.error", text: financeCall.raw });
            }

            const audit = await verifyAudit({
              dataDir: session.ws.dataDir,
              masterKeyFile: session.ws.masterKeyFile,
            });
            expect(audit.code).toBe(0);
            const auditJson = audit.stdout;
            expect(auditJson).toMatch(/allow/i);
            expect(auditJson).toMatch(/deny/i);
            leakChunks.push({ where: "audit.verify.stdout", text: audit.stdout });
            leakChunks.push({ where: "audit.verify.stderr", text: audit.stderr });

            const revoked = await revokeToken({
              dataDir: session.ws.dataDir,
              masterKeyFile: session.ws.masterKeyFile,
              tokenId: mcpToken.token_id,
            });
            expect(revoked.code).toBe(0);

            const after = await callToolCaptured(mcp, healthName, {
              metric: "heart_rate",
            });
            expect(after.ok).toBe(false);
            if (!after.ok) {
              assertOpaquePermissionDenied(after.error);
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
      }),
  );
});
