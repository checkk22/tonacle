import {
  CANARY_SECRET,
  DEFAULT_MIN_BUCKET_SIZE,
  HEALTH_TOOL,
  OPAQUE_PERMISSION_DENIED,
  TEST_MASTER_PASSPHRASE,
  assertCannotOpenPlain,
  assertDefined,
  assertDistinctDomainKeys,
  assertEncryptedAtRest,
  assertEndsWith,
  assertEqual,
  assertFileLacksAscii,
  assertGreaterThanOrEqual,
  assertLessThan,
  assertNotEqual,
  assertNotIncludes,
  b4SmallBucketPolicy,
  b6PublicCappedPolicy,
  callToolCaptured,
  countDecisions,
  dbPath,
  describe,
  emptyDomainsPolicy,
  expectAuditChainInvalid,
  expectAuditChainValid,
  expectOpaqueDenial,
  expiredHealthPolicy,
  financeEventWithIban,
  healthEventsWithCanary,
  ingestEvent,
  mintDomainIngestToken,
  mintHealthAggregateToken,
  mintMcpToken,
  mutateAuditViaFile,
  positiveWitnessHealthRead,
  rawOpaqueErrorCanonical,
  readDbBytes,
  revokeToken,
  runTonacle,
  scenarioTest,
  sensitivityDowngradeEvents,
  walkFiles,
  withMcpSession,
  withOpenFd,
  withOpenMcp,
  withTempServer,
  withVaultSession,
  withWorkspace,
  writePolicyFile,
} from "../lib/scenario.js";

describe("Scenario B — merge-blocking invariants", () => {
  scenarioTest(
    "B1 domain isolation rejects ../finance, unknown domains, and ATTACH DATABASE",
    async () => {
      await withVaultSession(async (session) => {
        const witness = await positiveWitnessHealthRead(session);
        await withOpenMcp(witness, async () => {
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
            expectOpaqueDenial(call);
            const audit = await expectAuditChainValid({
              dataDir: session.ws.dataDir,
              masterKeyFile: session.ws.masterKeyFile,
            });
            assertEqual(countDecisions(audit.entries, "deny"), denies + 1);
            denies += 1;
          }
          session.canaryCheck(witness.captured.map((t) => ({ where: "mcp", text: t })));
        });
      });
    },
  );

  scenarioTest(
    "B2 encryption at rest: no SQLite header, plain open fails, key isolation, no raw tokens",
    async () => {
      await withVaultSession(async (session) => {
        await mintDomainIngestToken(session, "health", "source-x");
        for (const name of ["health", "finance", "home", "docs", "audit"] as const) {
          // Force file existence; encryption probes throw descriptive reasons for mutants.
          readDbBytes(session.ws.dataDir, name);
          assertCannotOpenPlain(session.ws.dataDir, name);
          assertEncryptedAtRest(session.ws.dataDir, name);
        }

        assertDistinctDomainKeys(session.ws.dataDir, TEST_MASTER_PASSPHRASE);

        for (const file of walkFiles(session.ws.dataDir)) {
          for (const token of session.tokens) {
            assertFileLacksAscii(file, token);
          }
        }

        const witness = await positiveWitnessHealthRead(session);
        await withOpenMcp(witness, async () => {
          session.canaryCheck();
        });
      });
    },
  );

  scenarioTest(
    "B3 default-deny + zero error oracle: identical JSON-RPC envelope for every denial",
    async () => {
      await withVaultSession(async (session) => {
        const witness = await positiveWitnessHealthRead(session);
        await withOpenMcp(witness, async () => {
          /* witness used only to prove positive path on same vault */
        });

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
          await withMcpSession(session, c.token, async (mcp) => {
            const call = await callToolCaptured(mcp, c.tool, c.args);
            expectOpaqueDenial(call);
            envelopes.push(rawOpaqueErrorCanonical(call.rawHttpBody));
            const audit = await expectAuditChainValid({
              dataDir: session.ws.dataDir,
              masterKeyFile: session.ws.masterKeyFile,
            });
            assertEqual(countDecisions(audit.entries, "deny"), denies + 1);
            denies += 1;
          });
        }

        const expected = JSON.stringify(OPAQUE_PERMISSION_DENIED);
        let firstEnvelope: string | undefined;
        for (const env of envelopes) {
          assertEqual(env, expected);
          if (firstEnvelope === undefined) {
            firstEnvelope = env;
          } else {
            assertEqual(env, firstEnvelope);
          }
        }

        session.canaryCheck(envelopes.map((e, i) => ({ where: `deny[${i}]`, text: e })));
      });
    },
  );

  scenarioTest(
    "B4 aggregates hide CANARY_SECRET and suppress windows below min_bucket_size",
    async () => {
      await withVaultSession(async (session) => {
        const witness = await positiveWitnessHealthRead(session);
        const captured = [...witness.captured];
        await withOpenMcp(witness, async () => {
          for (const chunk of captured) {
            assertNotIncludes(chunk, CANARY_SECRET);
          }
        });

        await withVaultSession(async (smallSession) => {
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
            assertLessThan(res.status, 300, `small-bucket ingest status ${res.status}`);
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
          await withMcpSession(smallSession, tok.token, async (mcp) => {
            const call = await callToolCaptured(mcp, HEALTH_TOOL, {
              metric: "heart_rate",
            });
            expectOpaqueDenial(call);
            assertNotIncludes(call.raw, CANARY_SECRET);
            smallSession.canaryCheck(
              mcp.captured.map((t) => ({ where: "mcp.small", text: t })),
            );
          });
        });

        session.canaryCheck(captured.map((t) => ({ where: "mcp", text: t })));
      });
    },
  );

  scenarioTest(
    "B5 audit chain fails for flip, middle delete, truncate, and sha256-no-hmac rewrite",
    async () => {
      await withVaultSession(async (session) => {
        const witness = await positiveWitnessHealthRead(session);
        await withOpenMcp(witness, async () => {
          await callToolCaptured(witness, "finance_aggregate", { metric: "x" });
          await expectAuditChainValid({
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
          });
        });

        const ops = [
          "flip-decision",
          "delete-middle",
          "truncate-tail",
          "rewrite-sha256-no-hmac",
        ] as const;
        for (const op of ops) {
          await withVaultSession(async (s) => {
            const w = await positiveWitnessHealthRead(s);
            await withOpenMcp(w, async () => {
              await callToolCaptured(w, "finance_aggregate", { metric: "x" });
              // Extra allow/deny so middle-delete has ≥3 rows when possible
              await callToolCaptured(w, HEALTH_TOOL, { metric: "heart_rate" });
              await callToolCaptured(w, "finance_aggregate", { metric: "y" });
            });
            mutateAuditViaFile(
              { dataDir: s.ws.dataDir, masterKeyFile: s.ws.masterKeyFile },
              op,
            );
            await expectAuditChainInvalid({
              dataDir: s.ws.dataDir,
              masterKeyFile: s.ws.masterKeyFile,
            });
          });
        }

        session.canaryCheck();
      });
    },
  );

  scenarioTest(
    "B6 ingest compartmentalization + public token cannot read sensitivity-raised events",
    async () => {
      await withVaultSession(async (session) => {
        // Positive witness on the SAME server instance as the negatives.
        const witness = await positiveWitnessHealthRead(session);
        await withOpenMcp(witness, async () => {
          /* closed after witness */
        });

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
        assertGreaterThanOrEqual(
          cross.status,
          400,
          `cross-domain ingest must be denied with HTTP >= 400; got ${cross.status}`,
        );
        const afterCross = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        assertEqual(countDecisions(afterCross.entries, "deny"), denies + 1);
        denies += 1;

        const spoofEvents = healthEventsWithCanary(1);
        const spoofEvent = spoofEvents.find(() => true);
        assertDefined(spoofEvent, "sensitivity fixture produced no event");
        const spoof = await ingestEvent(session.server.baseUrl, healthTok.token, {
          ...spoofEvent,
          source: "not-source-x",
        });
        assertGreaterThanOrEqual(
          spoof.status,
          400,
          `source-spoof ingest must be denied with HTTP >= 400; got ${spoof.status}`,
        );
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
          assertLessThan(res.status, 300, `downgrade ingest status ${res.status}`);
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
        await withMcpSession(session, publicTok.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
          });
          expectOpaqueDenial(call);
          denies += 1;
        });

        const audit = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        assertGreaterThanOrEqual(countDecisions(audit.entries, "deny"), denies);

        session.canaryCheck([
          { where: "ingest.cross", text: cross.bodyText },
          { where: "ingest.spoof", text: spoof.bodyText },
          ...downgradeBodies.map((text, i) => ({
            where: `ingest.downgrade.${i}`,
            text,
          })),
        ]);
        assertEndsWith(dbPath(session.ws.dataDir, "health"), "health.db");
      });
    },
  );

  scenarioTest(
    "B7 master-key CLI: reject --master-key and env; accept --master-key-fd and --master-key-stdin",
    async () => {
      await withWorkspace(async (ws) => {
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
        assertNotEqual(rejectArg.code, 0, "serve --master-key must be rejected");
        assertNotIncludes(rejectArg.stdout, TEST_MASTER_PASSPHRASE);
        assertNotIncludes(rejectArg.stderr, TEST_MASTER_PASSPHRASE);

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
        assertNotEqual(rejectEnv.code, 0, "serve with master-key env must be rejected");
        assertNotIncludes(rejectEnv.stdout, TEST_MASTER_PASSPHRASE);
        assertNotIncludes(rejectEnv.stderr, TEST_MASTER_PASSPHRASE);

        // --master-key-fd
        await withOpenFd(ws.masterKeyFile, async (fd) => {
          await withTempServer(
            {
              dataDir: ws.dataDir + "-fd",
              masterKeyFile: ws.masterKeyFile,
              readyFile: ws.readyFile + ".fd",
              masterKeyMode: { type: "fd", fd },
            },
            async () => {
              /* server accepted fd-based master key */
            },
          );
        });

        // --master-key-stdin
        await withTempServer(
          {
            dataDir: ws.dataDir + "-stdin",
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile + ".stdin",
            masterKeyMode: { type: "stdin", passphrase: TEST_MASTER_PASSPHRASE },
          },
          async () => {
            /* server accepted stdin master key */
          },
        );
      });
    },
  );
});
