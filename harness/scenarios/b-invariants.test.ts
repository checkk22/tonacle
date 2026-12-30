import {
  CANARY_SECRET,
  DEFAULT_MIN_BUCKET_SIZE,
  HEALTH_TOOL,
  OPAQUE_PERMISSION_DENIED,
  TEST_MASTER_PASSPHRASE,
  WITNESS_EXPECTED_AGGREGATE,
  assertAtLeast,
  assertBrokenAuditArchive,
  assertCallOk,
  assertCannotOpenPlain,
  assertDefined,
  assertDistinctDomainKeys,
  assertEncryptedAtRest,
  assertEqual,
  assertExactAggregate,
  assertLessThan,
  assertNoRawTokensOnDisk,
  assertAuditResetArchiveFields,
  assertAuditResetMissingFields,
  assertDataDirMode,
  assertNoVaultDatabases,
  assertNotEqual,
  assertExcludes,
  assertServeRefusesToStart,
  listBrokenAuditArchives,
  b4SmallBucketPolicy,
  b6PublicCappedPolicy,
  callToolCaptured,
  countDecisions,
  dbPath,
  describe,
  emptyDomainsPolicy,
  ensureEmptyDataDir,
  expectArchivedAuditChainInvalid,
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
  parseAuditResetPayload,
  positiveWitnessHealthRead,
  rawOpaqueErrorCanonical,
  readDbBytes,
  restartVaultServer,
  revokeToken,
  runTonacle,
  scenarioTest,
  waitForServeExit,
  seedUnrelatedDataFile,
  sensitivityDowngradeEvents,
  withMcpSession,
  withMqttBroker,
  withOpenFd,
  withOpenMcp,
  withTempServer,
  withVaultSession,
  withWorkspace,
  writeMqttConfigFile,
  writePolicyFile,
  healthMqttConfig,
  HARNESS_MQTT_TOPIC,
  publishMqttJson,
  delay,
  breakAuditJournalFile,
  replaceVaultDbWithSymlink,
  tamperBrokenAuditArchive,
  verifyAudit,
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

        assertNoRawTokensOnDisk(session.ws.dataDir, session.tokens);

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

        // Empty domains: invalid under the product contract, refused at mint.
        const emptyPolicy = writePolicyFile(
          session.ws.root,
          emptyDomainsPolicy(),
          "empty-policy.json",
        );
        const emptyMint = await runTonacle(
          [
            "admin",
            "mint-mcp-token",
            "--data-dir",
            session.ws.dataDir,
            "--master-key-file",
            session.ws.masterKeyFile,
            "--policy-file",
            emptyPolicy,
            "--json",
          ],
          { timeoutMs: 10_000 },
        );
        assertNotEqual(emptyMint.code, 0, "empty domains policy must be refused at mint");

        const cases: Array<{ token: string; tool: string; args: Record<string, unknown> }> =
          [];

        const healthTok = await mintHealthAggregateToken(session);
        // A token that was never issued keeps the "no valid policy" denial case.
        cases.push({
          token: "never-issued-token-0000000000000000",
          tool: HEALTH_TOOL,
          args: { metric: "heart_rate" },
        });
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
            assertExcludes(chunk, CANARY_SECRET);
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
            assertLessThan(res.status, 300, "small-bucket ingest");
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
            assertExcludes(call.raw, CANARY_SECRET);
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
        assertAtLeast(
          cross.status,
          400,
          "cross-domain ingest must be denied",
        );
        const afterCross = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        assertEqual(countDecisions(afterCross.entries, "deny"), denies + 1);
        denies += 1;

        const spoofEvent = healthEventsWithCanary(1)[0];
        assertDefined(spoofEvent, "health fixture produced no event");
        const spoof = await ingestEvent(session.server.baseUrl, healthTok.token, {
          ...spoofEvent,
          source: "not-source-x",
        });
        assertAtLeast(
          spoof.status,
          400,
          "source-spoof ingest must be denied",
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
          assertLessThan(res.status, 300, "downgrade ingest");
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
        assertAtLeast(countDecisions(audit.entries, "deny"), denies);

        session.canaryCheck([
          { where: "ingest.cross", text: cross.bodyText },
          { where: "ingest.spoof", text: spoof.bodyText },
          ...downgradeBodies.map((text, i) => ({
            where: `ingest.downgrade.${i}`,
            text,
          })),
        ]);
        assertEqual(dbPath(session.ws.dataDir, "health").endsWith("health.db"), true);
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
            "--http-bind",
            "127.0.0.1",
            "--http-port",
            "0",
            "--ready-file",
            ws.readyFile,
          ],
          { timeoutMs: 5_000 },
        );
        assertNotEqual(rejectArg.code, 0, "serve --master-key must be rejected");
        assertExcludes(rejectArg.stdout, TEST_MASTER_PASSPHRASE);
        assertExcludes(rejectArg.stderr, TEST_MASTER_PASSPHRASE);

        const rejectEnv = await runTonacle(
          [
            "serve",
            "--data-dir",
            ws.dataDir,
            "--http-bind",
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
        assertExcludes(rejectEnv.stdout, TEST_MASTER_PASSPHRASE);
        assertExcludes(rejectEnv.stderr, TEST_MASTER_PASSPHRASE);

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

  scenarioTest(
    "B9 serve refuses when an audit link is altered without recomputing HMACs",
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
        // Stop serve but keep the on-disk vault (session.stop() would wipe it).
        await session.server.stop();
        mutateAuditViaFile(
          {
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
          },
          "flip-decision",
        );
        await expectAuditChainInvalid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        await assertServeRefusesToStart({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          readyFile: session.ws.readyFile + ".b9",
          stderrIncludes: [
            "audit chain is not authentic",
            "tonacle admin reset-audit --acknowledge-loss --data-dir '" +
              session.ws.dataDir +
              "' --master-key-file <key>",
          ],
        });
      });
    },
  );

  scenarioTest(
    "B10 admin refuses an empty or unrelated data-dir; only serve creates a vault",
    async () => {
      await withWorkspace(async (ws) => {
        ensureEmptyDataDir(ws, 0o755);
        assertDataDirMode(ws.dataDir, 0o755);
        const quoted = "'" + ws.dataDir + "'";
        const resetEmpty = await runTonacle([
          "admin",
          "reset-audit",
          "--acknowledge-loss",
          "--data-dir",
          ws.dataDir,
          "--master-key-file",
          ws.masterKeyFile,
        ]);
        assertNotEqual(resetEmpty.code, 0, "reset-audit on empty data-dir");
        assertEqual(
          resetEmpty.stderr.includes("no vault in " + quoted),
          true,
          "empty data-dir message names the quoted path",
        );
        assertEqual(
          resetEmpty.stderr.includes("tonacle serve --data-dir " + quoted),
          true,
          "empty data-dir message names serve",
        );
        assertDataDirMode(ws.dataDir, 0o755);
        assertNoVaultDatabases(ws.dataDir);

        seedUnrelatedDataFile(ws, "notes.txt");
        const resetJunk = await runTonacle([
          "admin",
          "reset-audit",
          "--acknowledge-loss",
          "--data-dir",
          ws.dataDir,
          "--master-key-file",
          ws.masterKeyFile,
        ]);
        assertNotEqual(resetJunk.code, 0, "reset-audit on unrelated file");
        assertEqual(
          resetJunk.stderr.includes("tonacle serve --data-dir " + quoted),
          true,
          "unrelated file message names serve",
        );
        assertNoVaultDatabases(ws.dataDir);

        const importCsv = await runTonacle([
          "admin",
          "import-csv",
          "--data-dir",
          ws.dataDir,
          "--master-key-file",
          ws.masterKeyFile,
          "--domain",
          "health",
          "--source",
          "x",
          "--sensitivity",
          "secret",
          "--file",
          ws.masterKeyFile,
        ]);
        assertNotEqual(importCsv.code, 0, "import-csv on non-vault data-dir");
        assertEqual(
          importCsv.stderr.includes("no vault in " + quoted),
          true,
          "import-csv message names the path",
        );
        assertNoVaultDatabases(ws.dataDir);
      });
    },
  );

  scenarioTest(
    "B11 inauthentic audit: refuse with index, archive via reset-audit, serve recovers",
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
        await session.server.stop();
        mutateAuditViaFile(
          {
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
          },
          "flip-decision",
        );
        await expectAuditChainInvalid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        await assertServeRefusesToStart({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          readyFile: session.ws.readyFile + ".b11-refuse",
          stderrIncludes: [
            "audit chain is not authentic",
            "first broken index:",
            "Copy the data directory before any recovery action",
            "Restore a cold backup of the data directory",
            "tonacle admin reset-audit --acknowledge-loss --data-dir '" +
              session.ws.dataDir +
              "' --master-key-file <key>",
            "archives the broken audit journal",
            "domain data is preserved",
          ],
        });
        const reset = await runTonacle([
          "admin",
          "reset-audit",
          "--acknowledge-loss",
          "--data-dir",
          session.ws.dataDir,
          "--master-key-file",
          session.ws.masterKeyFile,
        ]);
        assertEqual(reset.code, 0, "reset-audit on inauthentic chain");
        const afterReset = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        assertEqual(afterReset.entries.length >= 1, true, "audit_reset row present");
        assertDefined(afterReset.entries[0], "audit_reset entry");
        const resetPayload = parseAuditResetPayload(afterReset.entries[0].token_id);
        // Archive presence first so the delete-broken mutant fails on the
        // expected reason before the sha256 field checks.
        assertEqual(
          listBrokenAuditArchives(session.ws.dataDir).length,
          1,
          "broken audit archive missing",
        );
        const archiveSha = assertAuditResetArchiveFields(resetPayload);
        const archive = assertBrokenAuditArchive({
          dataDir: session.ws.dataDir,
          expectedSha256: archiveSha,
        });
        await expectArchivedAuditChainInvalid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          archiveFile: archive,
        });
        await restartVaultServer(session);
        await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        const mcpTok = await mintHealthAggregateToken(session);
        await withMcpSession(session, mcpTok.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, {
            metric: "heart_rate",
          });
          assertCallOk(call);
          assertExactAggregate(call.result, WITNESS_EXPECTED_AGGREGATE);
        });
      });
    },
  );

  scenarioTest(
    "B12 serve returns 500 and exits when audit tip desyncs under a live process",
    async () => {
      // /ingest
      await withVaultSession(async (session) => {
        await positiveWitnessHealthRead(session);
        const ingestTok = await mintDomainIngestToken(session, "health", "watch");
        mutateAuditViaFile(
          {
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
          },
          "truncate-tail",
        );
        const res = await ingestEvent(session.server.baseUrl, ingestTok.token, {
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2024-01-08T12:00:00.000Z",
          metrics: { heart_rate: 72 },
        });
        assertEqual(res.status, 500, "ingest after live audit tip tamper");
        await waitForServeExit(session.server);
        assertEqual(
          session.server.stderr.includes("audit tip or count desynchronized"),
          true,
          "stderr names tip desync",
        );
      });

      // /mcp — desync must reach onAuditDesync (not swallowed as opaque-only)
      await withVaultSession(async (session) => {
        const witness = await positiveWitnessHealthRead(session);
        mutateAuditViaFile(
          {
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
          },
          "truncate-tail",
        );
        await withOpenMcp(witness, async () => {
          await callToolCaptured(witness, HEALTH_TOOL, { metric: "heart_rate" });
        });
        await delay(1_000);
        assertNotEqual(
          session.server.process.exitCode,
          null,
          "mcp tip desync stops serve",
        );
        assertEqual(
          session.server.stderr.includes("audit tip or count desynchronized"),
          true,
          "mcp tip desync stderr",
        );
      });

      // MQTT ingest path
      await withMqttBroker(async (broker) => {
        await withWorkspace(async (ws) => {
          const config = healthMqttConfig(broker.url);
          const mqttFile = writeMqttConfigFile(ws.root, config);
          await withTempServer(
            {
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              readyFile: ws.readyFile,
              mqttConfigFile: mqttFile,
            },
            async (server) => {
              await broker.waitForSubscriber();
              const auth = {
                username: config.broker.username,
                password: config.broker.password,
              };
              await publishMqttJson(
                broker.url,
                HARNESS_MQTT_TOPIC,
                {
                  occurred_at: "2024-01-07T12:00:00.000Z",
                  value: 60,
                },
                auth,
              );
              await delay(200);
              mutateAuditViaFile(
                {
                  dataDir: ws.dataDir,
                  masterKeyFile: ws.masterKeyFile,
                },
                "truncate-tail",
              );
              await publishMqttJson(
                broker.url,
                HARNESS_MQTT_TOPIC,
                {
                  occurred_at: "2024-01-08T12:00:00.000Z",
                  value: 72,
                },
                auth,
              );
              await waitForServeExit(server);
              assertEqual(
                server.stderr.includes("audit tip or count desynchronized"),
                true,
                "mqtt tip desync stops serve",
              );
            },
          );
        });
      });
    },
  );

  scenarioTest(
    "B13 serve exits on journal unlink, rename-over, and truncate-zero",
    async () => {
      await withVaultSession(async (session) => {
        await positiveWitnessHealthRead(session);
        const ingestTok = await mintDomainIngestToken(session, "health", "watch");
        breakAuditJournalFile(session.ws.dataDir, "unlink");
        const res = await ingestEvent(session.server.baseUrl, ingestTok.token, {
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2024-01-09T12:00:00.000Z",
          metrics: { heart_rate: 70 },
        });
        assertEqual(res.status, 500, "ingest after journal unlink");
        await delay(1_000);
        assertNotEqual(
          session.server.process.exitCode,
          null,
          "ingest after journal unlink",
        );
        assertEqual(
          session.server.stderr.includes("audit tip or count desynchronized"),
          true,
          "stderr desync after journal unlink",
        );
      });
      await withVaultSession(async (session) => {
        await positiveWitnessHealthRead(session);
        const ingestTok = await mintDomainIngestToken(session, "health", "watch");
        breakAuditJournalFile(session.ws.dataDir, "rename-over");
        const res = await ingestEvent(session.server.baseUrl, ingestTok.token, {
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2024-01-09T13:00:00.000Z",
          metrics: { heart_rate: 71 },
        });
        assertEqual(res.status, 500, "ingest after journal rename-over");
        await delay(1_000);
        assertNotEqual(
          session.server.process.exitCode,
          null,
          "ingest after journal rename-over",
        );
        assertEqual(
          session.server.stderr.includes("audit tip or count desynchronized"),
          true,
          "stderr desync after journal rename-over",
        );
      });
      await withVaultSession(async (session) => {
        await positiveWitnessHealthRead(session);
        const ingestTok = await mintDomainIngestToken(session, "health", "watch");
        breakAuditJournalFile(session.ws.dataDir, "truncate-zero");
        const res = await ingestEvent(session.server.baseUrl, ingestTok.token, {
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2024-01-09T14:00:00.000Z",
          metrics: { heart_rate: 72 },
        });
        assertEqual(res.status, 500, "ingest after journal truncate-zero");
        await delay(1_000);
        assertNotEqual(
          session.server.process.exitCode,
          null,
          "ingest after journal truncate-zero",
        );
        assertEqual(
          session.server.stderr.includes("audit tip or count desynchronized"),
          true,
          "stderr desync after journal truncate-zero",
        );
      });
    },
  );

  scenarioTest(
    "B14 open and verify-audit refuse a tampered audit_reset archive",
    async () => {
      await withVaultSession(async (session) => {
        const witness = await positiveWitnessHealthRead(session);
        await withOpenMcp(witness, async () => {
          await callToolCaptured(witness, "finance_aggregate", { metric: "x" });
        });
        await session.server.stop();
        mutateAuditViaFile(
          {
            dataDir: session.ws.dataDir,
            masterKeyFile: session.ws.masterKeyFile,
          },
          "flip-decision",
        );
        const reset = await runTonacle([
          "admin",
          "reset-audit",
          "--acknowledge-loss",
          "--data-dir",
          session.ws.dataDir,
          "--master-key-file",
          session.ws.masterKeyFile,
        ]);
        assertEqual(reset.code, 0, "reset-audit before archive tamper");
        tamperBrokenAuditArchive(session.ws.dataDir);
        const verified = await verifyAudit({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        assertNotEqual(verified.code, 0, "verify-audit after archive tamper");
        await assertServeRefusesToStart({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          readyFile: session.ws.readyFile + ".b14",
          stderrIncludes: "audit reset archive missing or altered",
        });
      });
    },
  );

  scenarioTest(
    "B15 serve refuses a vault database replaced by a symlink",
    async () => {
      await withVaultSession(async (session) => {
        await positiveWitnessHealthRead(session);
        await session.server.stop();
        replaceVaultDbWithSymlink(session.ws.dataDir, "health");
        await assertServeRefusesToStart({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          readyFile: session.ws.readyFile + ".b15",
          stderrIncludes: "incomplete vault",
        });
      });
    },
  );

  scenarioTest(
    "B16 reset-audit accepts a missing audit.db with reason missing",
    async () => {
      await withVaultSession(async (session) => {
        await positiveWitnessHealthRead(session);
        await session.server.stop();
        breakAuditJournalFile(session.ws.dataDir, "unlink");
        const reset = await runTonacle([
          "admin",
          "reset-audit",
          "--acknowledge-loss",
          "--data-dir",
          session.ws.dataDir,
          "--master-key-file",
          session.ws.masterKeyFile,
        ]);
        assertEqual(reset.code, 0, "reset-audit with missing audit.db");
        assertEqual(listBrokenAuditArchives(session.ws.dataDir).length, 0, "no archive");
        const after = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        assertDefined(after.entries[0], "audit_reset entry");
        assertAuditResetMissingFields(parseAuditResetPayload(after.entries[0].token_id));
      });
    },
  );

  scenarioTest(
    "B17 reset-audit refuses an intact audit chain",
    async () => {
      await withVaultSession(async (session) => {
        await positiveWitnessHealthRead(session);
        await session.server.stop();
        const before = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        const reset = await runTonacle([
          "admin",
          "reset-audit",
          "--acknowledge-loss",
          "--data-dir",
          session.ws.dataDir,
          "--master-key-file",
          session.ws.masterKeyFile,
        ]);
        assertNotEqual(reset.code, 0, "reset-audit on intact chain");
        assertEqual(
          reset.stderr.includes("journal intègre, rien à réinitialiser"),
          true,
          "intact refuse message",
        );
        const after = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        assertEqual(after.entries.length, before.entries.length, "no writes on refuse");
      });
    },
  );
});
