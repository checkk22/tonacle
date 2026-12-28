import { describe, test, expect } from "vitest";
import {
  bootVaultSession,
  mintDomainIngestToken,
  mintHealthAggregateToken,
  positiveWitnessHealthRead,
} from "../lib/session.js";
import {
  assertOpaquePermissionDenied,
  callToolCaptured,
  connectMcp,
  extractJsonRpcError,
  listToolNames,
} from "../lib/mcp.js";
import { ingestEvent } from "../lib/ingest.js";
import {
  financeEventWithIban,
  healthEventsWithCanary,
  writePolicyFile,
  healthAggregatePolicy,
} from "../lib/fixtures.js";
import {
  CANARY_SECRET,
  DEFAULT_MIN_BUCKET_SIZE,
  OPAQUE_PERMISSION_DENIED,
} from "../lib/contract.js";
import {
  assertCannotOpenPlain,
  dbPath,
  hasSqliteHeader,
  readDbBytes,
  walkFiles,
  fileContainsAscii,
} from "../lib/disk.js";
import {
  corruptAuditDecisionDenyToAllow,
  deleteMiddleAuditBytes,
  expectAuditChainInvalid,
  expectAuditChainValid,
  truncateAuditTail,
} from "../lib/audit.js";
import { mintMcpToken, revokeToken, verifyAudit } from "../lib/cli.js";
import { assertNoCanaryLeaks } from "../lib/canary.js";
import { withExpectedFailureLog } from "../lib/expect-fail.js";

describe("Scenario B — merge-blocking invariants", () => {
  test.fails(
    "B1 domain isolation rejects ../finance, unknown domains, and ATTACH DATABASE",
    async () =>
      withExpectedFailureLog("B1", async () => {
      const session = await bootVaultSession();
      try {
        const witness = await positiveWitnessHealthRead(session);
        const names = await listToolNames(witness.client);
        const healthName =
          names.find((n) => n.includes("health")) ?? "health_aggregate";

        const attacks = [
          { metric: "heart_rate", domain: "../finance" },
          { metric: "heart_rate", domain: "espionage" },
          {
            metric: "heart_rate",
            sql_hint: "ATTACH DATABASE 'finance.db' AS f",
          },
        ];
        for (const args of attacks) {
          const call = await callToolCaptured(witness, healthName, args);
          expect(call.ok).toBe(false);
          if (!call.ok) assertOpaquePermissionDenied(call.error);
          const audit = await verifyAudit({
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
          });
          expect(audit.code).toBe(0);
          expect(audit.stdout).toMatch(/deny/i);
        }
        await witness.close();
        session.canaryCheck(witness.captured.map((t) => ({ where: "mcp", text: t })));
      } finally {
        await session.stop();
      }
      }),
  );

  test.fails(
    "B2 encryption at rest: no SQLite header, plain open fails, distinct keys, no raw tokens on disk",
    async () =>
      withExpectedFailureLog("B2", async () => {
      const session = await bootVaultSession();
      try {
        await mintDomainIngestToken(session, "health", "source-x");
        const health = readDbBytes(session.ws.dataDir, "health");
        const finance = readDbBytes(session.ws.dataDir, "finance");
        const audit = readDbBytes(session.ws.dataDir, "audit");

        expect(hasSqliteHeader(health)).toBe(false);
        expect(hasSqliteHeader(finance)).toBe(false);
        expect(hasSqliteHeader(audit)).toBe(false);

        assertCannotOpenPlain(session.ws.dataDir, "health");
        assertCannotOpenPlain(session.ws.dataDir, "finance");
        assertCannotOpenPlain(session.ws.dataDir, "audit");

        // Distinct derived keys: health key must not decrypt finance (byte inequality of
        // ciphertext is necessary but not sufficient; real vault must enforce via KDF).
        expect(health.equals(finance)).toBe(false);

        for (const file of walkFiles(session.ws.dataDir)) {
          for (const token of session.tokens) {
            expect(fileContainsAscii(file, token)).toBe(false);
          }
        }

        // Positive witness so a universal-empty-disk stub cannot pass alone.
        const witness = await positiveWitnessHealthRead(session);
        await witness.close();
        session.canaryCheck();
      } finally {
        await session.stop();
      }
      }),
  );

  test.fails(
    "B3 default-deny + zero error oracle: identical JSON-RPC envelope for every denial",
    async () =>
      withExpectedFailureLog("B3", async () => {
      const session = await bootVaultSession();
      try {
        // Positive precondition on the same server.
        const witness = await positiveWitnessHealthRead(session);
        await witness.close();

        const envelopes: string[] = [];

        const emptyPolicy = writePolicyFile(
          session.ws.root,
          healthAggregatePolicy({ domains: [], allowed_fields: [] }),
          "empty-policy.json",
        );
        const emptyTok = await mintMcpToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          policyFile: emptyPolicy,
        });
        session.tokens.push(emptyTok.token);

        const cases: Array<{ token: string; tool: string; args: Record<string, unknown> }> =
          [];

        cases.push({
          token: emptyTok.token,
          tool: "health_aggregate",
          args: { metric: "heart_rate" },
        });

        const healthTok = await mintHealthAggregateToken(session);
        cases.push({
          token: healthTok.token,
          tool: "health_aggregate",
          args: { domain: "missing_domain_xyz", metric: "heart_rate" },
        });
        cases.push({
          token: healthTok.token,
          tool: "finance_aggregate",
          args: { metric: "amount_cents" },
        });
        cases.push({
          token: healthTok.token,
          tool: "health_aggregate",
          args: { metric: "not_a_listed_metric_zzz" },
        });
        cases.push({
          token: healthTok.token,
          tool: "totally_unknown_tool",
          args: {},
        });

        const expiredPolicy = writePolicyFile(
          session.ws.root,
          healthAggregatePolicy({
            expires_at: new Date(Date.now() - 60_000).toISOString(),
          }),
          "expired-policy.json",
        );
        const expired = await mintMcpToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          policyFile: expiredPolicy,
        });
        session.tokens.push(expired.token);
        cases.push({
          token: expired.token,
          tool: "health_aggregate",
          args: { metric: "heart_rate" },
        });

        const revocable = await mintHealthAggregateToken(session);
        await revokeToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          tokenId: revocable.token_id,
        });
        cases.push({
          token: revocable.token,
          tool: "health_aggregate",
          args: { metric: "heart_rate" },
        });

        for (const c of cases) {
          const mcp = await connectMcp(session.server.baseUrl, c.token);
          try {
            const call = await callToolCaptured(mcp, c.tool, c.args);
            expect(call.ok).toBe(false);
            if (!call.ok) {
              assertOpaquePermissionDenied(call.error);
              const extracted = extractJsonRpcError(call.error);
              envelopes.push(
                JSON.stringify({
                  code: extracted.code,
                  message: extracted.message,
                  data: extracted.data,
                }),
              );
            }
            const audit = await verifyAudit({
              dataDir: session.ws.dataDir,
              masterKeyFile: session.ws.masterKeyFile,
            });
            expect(audit.code).toBe(0);
            expect(audit.stdout).toMatch(/deny/i);
          } finally {
            await mcp.close();
          }
        }

        const expected = JSON.stringify(OPAQUE_PERMISSION_DENIED);
        for (const env of envelopes) {
          expect(env).toBe(expected);
        }
        // All denial envelopes byte-identical to each other.
        for (let i = 1; i < envelopes.length; i += 1) {
          expect(envelopes[i]).toBe(envelopes[0]);
        }

        session.canaryCheck(envelopes.map((e, i) => ({ where: `deny[${i}]`, text: e })));
      } finally {
        await session.stop();
      }
      }),
  );

  test.fails(
    "B4 aggregates hide CANARY_SECRET and suppress windows below min_bucket_size",
    async () =>
      withExpectedFailureLog("B4", async () => {
      const session = await bootVaultSession();
      try {
        const ingest = await mintDomainIngestToken(session, "health", "source-x");
        // Seed a full bucket for the positive path.
        for (const ev of healthEventsWithCanary(DEFAULT_MIN_BUCKET_SIZE)) {
          const res = await ingestEvent(session.server.baseUrl, ingest.token, ev);
          expect(res.status).toBeLessThan(300);
        }

        const witness = await positiveWitnessHealthRead(session);
        const captured = [...witness.captured];
        for (const chunk of captured) {
          expect(chunk.includes(CANARY_SECRET)).toBe(false);
          expect(Buffer.from(chunk, "utf8").includes(Buffer.from(CANARY_SECRET))).toBe(
            false,
          );
        }

        // Small window: 1–2 events must yield no aggregate values.
        const smallSession = await bootVaultSession();
        try {
          const smallIngest = await mintDomainIngestToken(
            smallSession,
            "health",
            "source-x",
          );
          for (const ev of healthEventsWithCanary(2)) {
            await ingestEvent(smallSession.server.baseUrl, smallIngest.token, ev);
          }
          const tok = await mintHealthAggregateToken(smallSession, {
            min_bucket_size: DEFAULT_MIN_BUCKET_SIZE,
          });
          const mcp = await connectMcp(smallSession.server.baseUrl, tok.token);
          try {
            const names = await listToolNames(mcp.client);
            const healthName =
              names.find((n) => n.includes("health")) ?? "health_aggregate";
            const call = await callToolCaptured(mcp, healthName, {
              metric: "heart_rate",
            });
            // Must not return numeric aggregates for undersized bucket.
            if (call.ok) {
              const raw = call.raw;
              expect(raw).not.toMatch(/"avg"\s*:\s*\d/);
              expect(raw).not.toMatch(/"min"\s*:\s*\d/);
              expect(raw).not.toMatch(/"max"\s*:\s*\d/);
              expect(raw.includes(CANARY_SECRET)).toBe(false);
            } else {
              assertOpaquePermissionDenied(call.error);
            }
            smallSession.canaryCheck(
              mcp.captured.map((t) => ({ where: "mcp.small", text: t })),
            );
          } finally {
            await mcp.close();
          }
        } finally {
          await smallSession.stop();
        }

        await witness.close();
        session.canaryCheck(captured.map((t) => ({ where: "mcp", text: t })));
      } finally {
        await session.stop();
      }
      }),
  );

  test.fails(
    "B5 audit chain fails separately for field flip, middle deletion, and tail truncation",
    async () =>
      withExpectedFailureLog("B5", async () => {
      const session = await bootVaultSession();
      try {
        const witness = await positiveWitnessHealthRead(session);
        // Force a deny so audit has content once real vault exists.
        await callToolCaptured(witness, "finance_aggregate", { metric: "x" });
        await witness.close();
        await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });

        // Case 1: decision field mutated
        const s1 = await bootVaultSession();
        try {
          const w = await positiveWitnessHealthRead(s1);
          await callToolCaptured(w, "finance_aggregate", { metric: "x" });
          await w.close();
          corruptAuditDecisionDenyToAllow(s1.ws.dataDir);
          await expectAuditChainInvalid({
            dataDir: s1.ws.dataDir,
            masterKeyFile: s1.ws.masterKeyFile,
          });
        } finally {
          await s1.stop();
        }

        // Case 2: middle bytes removed
        const s2 = await bootVaultSession();
        try {
          const w = await positiveWitnessHealthRead(s2);
          await callToolCaptured(w, "finance_aggregate", { metric: "x" });
          await w.close();
          deleteMiddleAuditBytes(s2.ws.dataDir);
          await expectAuditChainInvalid({
            dataDir: s2.ws.dataDir,
            masterKeyFile: s2.ws.masterKeyFile,
          });
        } finally {
          await s2.stop();
        }

        // Case 3: truncated tail
        const s3 = await bootVaultSession();
        try {
          const w = await positiveWitnessHealthRead(s3);
          await callToolCaptured(w, "finance_aggregate", { metric: "x" });
          await w.close();
          truncateAuditTail(s3.ws.dataDir);
          await expectAuditChainInvalid({
            dataDir: s3.ws.dataDir,
            masterKeyFile: s3.ws.masterKeyFile,
          });
        } finally {
          await s3.stop();
        }

        session.canaryCheck();
      } finally {
        await session.stop();
      }
      }),
  );

  test.fails(
    "B6 ingest compartmentalization: wrong domain, spoofed source, lowered sensitivity rejected",
    async () =>
      withExpectedFailureLog("B6", async () => {
      const session = await bootVaultSession();
      try {
        const healthTok = await mintDomainIngestToken(session, "health", "source-x");
        // Wrong domain with health token
        const cross = await ingestEvent(
          session.server.baseUrl,
          healthTok.token,
          financeEventWithIban(),
        );
        expect(cross.status).toBeGreaterThanOrEqual(400);
        assertNoCanaryLeaks({
          tokens: session.tokens,
          chunks: [{ where: "ingest.cross", text: cross.bodyText }],
        });

        // Spoofed source
        const spoof = await ingestEvent(
          session.server.baseUrl,
          healthTok.token,
          {
            ...healthEventsWithCanary(1)[0]!,
            source: "not-source-x",
          },
        );
        expect(spoof.status).toBeGreaterThanOrEqual(400);

        // Sensitivity downgrade attempt
        const downgrade = await ingestEvent(
          session.server.baseUrl,
          healthTok.token,
          {
            domain: "health",
            source: "source-x",
            sensitivity: "public",
            occurred_at: new Date().toISOString(),
            metrics: { heart_rate: 70 },
            raw_notes: "should stay secret-classified",
          },
        );
        // Rejected OR accepted only with server-imposed minimum sensitivity ≥ secret.
        if (downgrade.status < 300) {
          const body = JSON.stringify(downgrade.json);
          expect(body).toMatch(/secret|top_secret/i);
          expect(body).not.toMatch(/"sensitivity"\s*:\s*"public"/);
        } else {
          expect(downgrade.status).toBeGreaterThanOrEqual(400);
        }

        // Positive witness on same server (ingest success path once vault exists).
        const witness = await positiveWitnessHealthRead(session);
        await witness.close();

        const audit = await verifyAudit({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        expect(audit.code).toBe(0);
        expect(audit.stdout).toMatch(/deny/i);

        session.canaryCheck([
          { where: "ingest.cross", text: cross.bodyText },
          { where: "ingest.spoof", text: spoof.bodyText },
          { where: "ingest.downgrade", text: downgrade.bodyText },
        ]);

        // Silence unused path helper in typecheck when stub has no real dbs yet.
        expect(dbPath(session.ws.dataDir, "health").endsWith("health.db")).toBe(true);
      } finally {
        await session.stop();
      }
      }),
  );
});
