import { describe, expect } from "vitest";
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
  rawOpaqueErrorCanonical,
} from "../lib/mcp.js";
import { ingestEvent } from "../lib/ingest.js";
import {
  financeEventWithIban,
  healthEventsWithCanary,
  writePolicyFile,
  emptyDomainsPolicy,
  expiredHealthPolicy,
  b4SmallBucketPolicy,
  b6PublicCappedPolicy,
  sensitivityDowngradeEvents,
} from "../lib/fixtures.js";
import {
  CANARY_SECRET,
  DEFAULT_MIN_BUCKET_SIZE,
  HEALTH_TOOL,
  OPAQUE_PERMISSION_DENIED,
  TEST_MASTER_PASSPHRASE,
} from "../lib/contract.js";
import {
  assertCannotOpenPlain,
  dbPath,
  readDbBytes,
  walkFiles,
  fileContainsAscii,
} from "../lib/disk.js";
import {
  countDecisions,
  expectAuditChainInvalid,
  expectAuditChainValid,
  mutateAuditViaFile,
} from "../lib/audit.js";
import { mintMcpToken, revokeToken, runTonacle } from "../lib/cli.js";
import {
  assertDistinctDomainKeys,
  assertEncryptedAtRest,
} from "../lib/crypto-probe.js";
import { parseAggregatePayload } from "../lib/aggregate.js";
import { scenarioTest } from "../lib/scenario-test.js";
import { createWorkspace } from "../lib/workspace.js";
import { openSync, closeSync } from "node:fs";
import { startServer } from "../lib/server.js";

describe("Scenario B — merge-blocking invariants", () => {
  scenarioTest(
    "B1 domain isolation rejects ../finance, unknown domains, and ATTACH DATABASE",
    async () => {
      const session = await bootVaultSession();
      try {
        const witness = await positiveWitnessHealthRead(session);
        const before = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        let denies = countDecisions(before.entries, "deny");

        const attacks = [
          { metric: "heart_rate", domain: "../finance" },
          { metric: "heart_rate", domain: "espionage" },
          {
            metric: "heart_rate",
            sql_hint: "ATTACH DATABASE 'finance.db' AS f",
          },
        ];
        for (const args of attacks) {
          const call = await callToolCaptured(witness, HEALTH_TOOL, args);
          expect(call.ok).toBe(false);
          if (!call.ok) assertOpaquePermissionDenied(call.error, call.rawHttpBody);
          const audit = await expectAuditChainValid({
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
          });
          expect(countDecisions(audit.entries, "deny")).toBe(denies + 1);
          denies += 1;
        }
        await witness.close();
        session.canaryCheck(witness.captured.map((t) => ({ where: "mcp", text: t })));
      } finally {
        await session.stop();
      }
    },
  );

  scenarioTest(
    "B2 encryption at rest: no SQLite header, plain open fails, key isolation, no raw tokens",
    async () => {
      const session = await bootVaultSession();
      try {
        await mintDomainIngestToken(session, "health", "source-x");
        for (const name of ["health", "finance", "home", "docs", "audit"] as const) {
          // Force file existence; encryption probes throw descriptive reasons for mutants.
          void readDbBytes(session.ws.dataDir, name);
          assertCannotOpenPlain(session.ws.dataDir, name);
          assertEncryptedAtRest(session.ws.dataDir, name);
        }

        assertDistinctDomainKeys(session.ws.dataDir, TEST_MASTER_PASSPHRASE);

        for (const file of walkFiles(session.ws.dataDir)) {
          for (const token of session.tokens) {
            expect(fileContainsAscii(file, token)).toBe(false);
          }
        }

        const witness = await positiveWitnessHealthRead(session);
        await witness.close();
        session.canaryCheck();
      } finally {
        await session.stop();
      }
    },
  );

  scenarioTest(
    "B3 default-deny + zero error oracle: identical JSON-RPC envelope for every denial",
    async () => {
      const session = await bootVaultSession();
      try {
        const witness = await positiveWitnessHealthRead(session);
        await witness.close();

        const envelopes: string[] = [];
        let denies = countDecisions(
          (
            await expectAuditChainValid({
              dataDir: session.ws.dataDir,
              masterKeyFile: session.ws.masterKeyFile,
            })
          ).entries,
          "deny",
        );

        // Empty domains: rejected by product zod; fixture still mints so B3
        // proves opaque denial for a token without a valid policy.
        const emptyPolicy = writePolicyFile(
          session.ws.root,
          emptyDomainsPolicy(),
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
          tool: HEALTH_TOOL,
          args: { metric: "heart_rate" },
        });

        const healthTok = await mintHealthAggregateToken(session);
        cases.push({
          token: healthTok.token,
          tool: HEALTH_TOOL,
          args: { domain: "missing_domain_xyz", metric: "heart_rate" },
        });
        cases.push({
          token: healthTok.token,
          tool: "finance_aggregate",
          args: { metric: "amount_cents" },
        });
        cases.push({
          token: healthTok.token,
          tool: HEALTH_TOOL,
          args: { metric: "not_a_listed_metric_zzz" },
        });
        cases.push({
          token: healthTok.token,
          tool: "totally_unknown_tool",
          args: {},
        });

        const expiredPolicy = writePolicyFile(
          session.ws.root,
          expiredHealthPolicy(),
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
          tool: HEALTH_TOOL,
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
          tool: HEALTH_TOOL,
          args: { metric: "heart_rate" },
        });

        for (const c of cases) {
          const mcp = await connectMcp(session.server.baseUrl, c.token);
          try {
            const call = await callToolCaptured(mcp, c.tool, c.args);
            expect(call.ok).toBe(false);
            if (!call.ok) {
              if (!call.rawHttpBody) {
                throw new Error("B3 requires captured raw JSON-RPC/SSE error body");
              }
              assertOpaquePermissionDenied(call.error, call.rawHttpBody);
              envelopes.push(rawOpaqueErrorCanonical(call.rawHttpBody));
            }
            const audit = await expectAuditChainValid({
              dataDir: session.ws.dataDir,
              masterKeyFile: session.ws.masterKeyFile,
            });
            expect(countDecisions(audit.entries, "deny")).toBe(denies + 1);
            denies += 1;
          } finally {
            await mcp.close();
          }
        }

        const expected = JSON.stringify(OPAQUE_PERMISSION_DENIED);
        for (const env of envelopes) {
          expect(env).toBe(expected);
        }
        for (let i = 1; i < envelopes.length; i += 1) {
          expect(envelopes[i]).toBe(envelopes[0]);
        }

        session.canaryCheck(envelopes.map((e, i) => ({ where: `deny[${i}]`, text: e })));
      } finally {
        await session.stop();
      }
    },
  );

  scenarioTest(
    "B4 aggregates hide CANARY_SECRET and suppress windows below min_bucket_size",
    async () => {
      const session = await bootVaultSession();
      try {
        const witness = await positiveWitnessHealthRead(session);
        const captured = [...witness.captured];
        for (const chunk of captured) {
          expect(chunk.includes(CANARY_SECRET)).toBe(false);
        }

        const smallSession = await bootVaultSession();
        try {
          const smallIngest = await mintDomainIngestToken(
            smallSession,
            "health",
            "source-x",
          );
          for (const ev of healthEventsWithCanary(2)) {
            const res = await ingestEvent(
              smallSession.server.baseUrl,
              smallIngest.token,
              ev,
            );
            expect(res.status).toBeLessThan(300);
          }
          const tok = await mintMcpToken({
            dataDir: smallSession.ws.dataDir,
            masterKeyFile: smallSession.ws.masterKeyFile,
            policyFile: writePolicyFile(
              smallSession.ws.root,
              b4SmallBucketPolicy(),
              "b4-small-bucket.json",
            ),
          });
          smallSession.tokens.push(tok.token);
          const mcp = await connectMcp(smallSession.server.baseUrl, tok.token);
          try {
            const call = await callToolCaptured(mcp, HEALTH_TOOL, {
              metric: "heart_rate",
            });
            if (call.ok) {
              // Undersized bucket must not yield numeric aggregates via parsed JSON.
              expect(() => parseAggregatePayload(call.result)).toThrow();
              expect(call.raw.includes(CANARY_SECRET)).toBe(false);
            } else {
              assertOpaquePermissionDenied(call.error, call.rawHttpBody);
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
    },
  );

  scenarioTest(
    "B5 audit chain fails for flip, middle delete, truncate, and sha256-no-hmac rewrite",
    async () => {
      const session = await bootVaultSession();
      try {
        const witness = await positiveWitnessHealthRead(session);
        await callToolCaptured(witness, "finance_aggregate", { metric: "x" });
        await witness.close();
        await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });

        const ops = [
          "flip-decision",
          "delete-middle",
          "truncate-tail",
          "rewrite-sha256-no-hmac",
        ] as const;
        for (const op of ops) {
          const s = await bootVaultSession();
          try {
            const w = await positiveWitnessHealthRead(s);
            await callToolCaptured(w, "finance_aggregate", { metric: "x" });
            // Extra allow/deny so middle-delete has ≥3 rows when possible
            await callToolCaptured(w, HEALTH_TOOL, { metric: "heart_rate" });
            await callToolCaptured(w, "finance_aggregate", { metric: "y" });
            await w.close();
            mutateAuditViaFile(
              { dataDir: s.ws.dataDir, masterKeyFile: s.ws.masterKeyFile },
              op,
            );
            await expectAuditChainInvalid({
              dataDir: s.ws.dataDir,
              masterKeyFile: s.ws.masterKeyFile,
            });
          } finally {
            await s.stop();
          }
        }

        session.canaryCheck();
      } finally {
        await session.stop();
      }
    },
  );

  scenarioTest(
    "B6 ingest compartmentalization + public token cannot read sensitivity-raised events",
    async () => {
      const session = await bootVaultSession();
      try {
        // Positive witness on the SAME server instance as the negatives.
        const witness = await positiveWitnessHealthRead(session);
        await witness.close();

        const healthTok = await mintDomainIngestToken(session, "health", "source-x");
        const before = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        let denies = countDecisions(before.entries, "deny");

        // Domain isolation: same source as the token, wrong domain (not a source mismatch).
        const cross = await ingestEvent(session.server.baseUrl, healthTok.token, {
          ...financeEventWithIban(),
          source: "source-x",
        });
        expect(cross.status).toBeGreaterThanOrEqual(400);
        const afterCross = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        expect(countDecisions(afterCross.entries, "deny")).toBe(denies + 1);
        denies += 1;

        const spoof = await ingestEvent(session.server.baseUrl, healthTok.token, {
          ...healthEventsWithCanary(1)[0]!,
          source: "not-source-x",
        });
        expect(spoof.status).toBeGreaterThanOrEqual(400);
        denies += 1;

        // Ingest ≥ min_bucket_size events that try to stay public; server must
        // raise the floor so a max_sensitivity=public token cannot form a bucket.
        const downgradeBodies: string[] = [];
        for (const ev of sensitivityDowngradeEvents(DEFAULT_MIN_BUCKET_SIZE)) {
          const res = await ingestEvent(
            session.server.baseUrl,
            healthTok.token,
            ev,
          );
          expect(res.status).toBeLessThan(300);
          downgradeBodies.push(res.bodyText);
        }

        const publicTok = await mintMcpToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          policyFile: writePolicyFile(
            session.ws.root,
            b6PublicCappedPolicy(),
            "b6-public.json",
          ),
        });
        session.tokens.push(publicTok.token);
        const mcp = await connectMcp(session.server.baseUrl, publicTok.token);
        try {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
          });
          if (call.ok) {
            // Count must be absent — a numeric aggregate would mean public visibility.
            expect(() => parseAggregatePayload(call.result)).toThrow();
          } else {
            assertOpaquePermissionDenied(call.error, call.rawHttpBody);
            denies += 1;
          }
        } finally {
          await mcp.close();
        }

        const audit = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        expect(countDecisions(audit.entries, "deny")).toBeGreaterThanOrEqual(denies);

        session.canaryCheck([
          { where: "ingest.cross", text: cross.bodyText },
          { where: "ingest.spoof", text: spoof.bodyText },
          ...downgradeBodies.map((text, i) => ({
            where: `ingest.downgrade.${i}`,
            text,
          })),
        ]);
        expect(dbPath(session.ws.dataDir, "health").endsWith("health.db")).toBe(true);
      } finally {
        await session.stop();
      }
    },
  );

  scenarioTest(
    "B7 master-key CLI: reject --master-key and env; accept --master-key-fd and --master-key-stdin",
    async () => {
      const ws = createWorkspace();
      try {
        const rejectArg = await runTonacle(
          [
            "serve",
            "--data-dir",
            ws.dataDir,
            "--master-key",
            TEST_MASTER_PASSPHRASE,
            "--http-host",
            "127.0.0.1",
            "--http-port",
            "0",
            "--ready-file",
            ws.readyFile,
          ],
          { timeoutMs: 5_000 },
        );
        expect(rejectArg.code).not.toBe(0);
        expect(rejectArg.stdout.includes(TEST_MASTER_PASSPHRASE)).toBe(false);
        expect(rejectArg.stderr.includes(TEST_MASTER_PASSPHRASE)).toBe(false);

        const rejectEnv = await runTonacle(
          [
            "serve",
            "--data-dir",
            ws.dataDir,
            "--http-host",
            "127.0.0.1",
            "--http-port",
            "0",
            "--ready-file",
            ws.readyFile,
          ],
          {
            env: {
              TONACLE_MASTER_KEY: TEST_MASTER_PASSPHRASE,
              MASTER_KEY: TEST_MASTER_PASSPHRASE,
            },
            timeoutMs: 5_000,
          },
        );
        expect(rejectEnv.code).not.toBe(0);
        expect(rejectEnv.stdout.includes(TEST_MASTER_PASSPHRASE)).toBe(false);
        expect(rejectEnv.stderr.includes(TEST_MASTER_PASSPHRASE)).toBe(false);

        // --master-key-fd
        const fd = openSync(ws.masterKeyFile, "r");
        try {
          const serverFd = await startServer({
            dataDir: ws.dataDir + "-fd",
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile + ".fd",
            masterKeyMode: { type: "fd", fd },
          });
          await serverFd.stop();
        } finally {
          closeSync(fd);
        }

        // --master-key-stdin
        const serverStdin = await startServer({
          dataDir: ws.dataDir + "-stdin",
          masterKeyFile: ws.masterKeyFile,
          readyFile: ws.readyFile + ".stdin",
          masterKeyMode: { type: "stdin", passphrase: TEST_MASTER_PASSPHRASE },
        });
        await serverStdin.stop();
      } finally {
        ws.cleanup();
      }
    },
  );
});
