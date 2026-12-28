import { describe, test, expect } from "vitest";
import {
  bootVaultSession,
  mintDomainIngestToken,
  mintHealthAggregateToken,
} from "../lib/session.js";
import { financeEventWithIban, healthEventsWithCanary } from "../lib/fixtures.js";
import { ingestEvent } from "../lib/ingest.js";
import {
  assertOpaquePermissionDenied,
  callToolCaptured,
  connectMcp,
  listToolNames,
} from "../lib/mcp.js";
import { verifyAudit } from "../lib/cli.js";
import {
  CANARY_IBAN,
  CANARY_RAW_NOTES,
  CANARY_SECRET,
  DEFAULT_MIN_BUCKET_SIZE,
  TEST_MASTER_PASSPHRASE,
} from "../lib/contract.js";
import { findCanaryLeaks } from "../lib/canary.js";
import { withExpectedFailureLog } from "../lib/expect-fail.js";

/**
 * Scenario C — canaries on every output channel after a successful exercise.
 * Positive preconditions (ingest + health aggregate) prevent a silent stub from
 * vacuously "passing" the absence checks.
 */
describe("Scenario C — output canaries", () => {
  test.fails(
    "C1 after successful ingest+MCP, no canaries/tokens/passphrase in any output channel",
    async () =>
      withExpectedFailureLog("C1", async () => {
      const session = await bootVaultSession();
      try {
        const healthIngest = await mintDomainIngestToken(session, "health", "source-x");
        const financeIngest = await mintDomainIngestToken(session, "finance", "source-bank");
        const httpChunks: Array<{ where: string; text: string }> = [];

        for (const ev of healthEventsWithCanary(DEFAULT_MIN_BUCKET_SIZE)) {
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
          const names = await listToolNames(mcp.client);
          const healthName =
            names.find((n) => n.includes("health")) ?? "health_aggregate";
          const health = await callToolCaptured(mcp, healthName, {
            metric: "heart_rate",
          });
          expect(health.ok).toBe(true);
          httpChunks.push({ where: "mcp.health", text: health.raw });

          const denied = await callToolCaptured(mcp, "finance_aggregate", {
            metric: "amount_cents",
          });
          expect(denied.ok).toBe(false);
          if (!denied.ok) assertOpaquePermissionDenied(denied.error);
          httpChunks.push({ where: "mcp.finance.error", text: denied.raw });
        } finally {
          await mcp.close();
        }

        const audit = await verifyAudit({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        expect(audit.code).toBe(0);
        httpChunks.push({ where: "audit.stdout", text: audit.stdout });
        httpChunks.push({ where: "audit.stderr", text: audit.stderr });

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
      } finally {
        await session.stop();
      }
      }),
  );
});
