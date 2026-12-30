import {
  DEFAULT_MIN_BUCKET_SIZE,
  HEALTH_TOOL,
  HOME_TOOL,
  INGEST_CONFLICT_LIMIT,
  WITNESS_EXPECTED_AGGREGATE,
  assertAtLeast,
  assertCallOk,
  assertDefined,
  assertEqual,
  assertExactAggregate,
  assertExcludes,
  assertIncludes,
  assertLessThan,
  assertNotEqual,
  assertServeLockUnavailable,
  assertServeRefusesToStart,
  callToolCaptured,
  countDecisions,
  countTokenId,
  dbByteLength,
  delay,
  describe,
  expectAuditChainValid,
  expectOpaqueDenial,
  healthAggregatePolicy,
  healthMqttConfig,
  HARNESS_MQTT_SOURCE,
  HARNESS_MQTT_SUB_ID,
  HARNESS_MQTT_TOPIC,
  ingestEvent,
  installAuditInsertAbort,
  dropAuditInsertAbort,
  mintIngestToken,
  mintMcpToken,
  mqttAllowAuditId,
  mqttRateLimitedAuditId,
  mqttRejectAuditId,
  publishMqttJson,
  publishMqttRaw,
  publishMqttRawBurst,
  publishMqttWitnessSeries,
  runTonacle,
  scenarioTest,
  seedHomeStatePoints,
  waitForServeExit,
  waitUntil,
  withMcpSession,
  withMqttBroker,
  withTempServer,
  withWorkspace,
  writeMqttConfigFile,
  writeMqttConfigSymlink,
  writePolicyFile,
  clearReadyFile,
} from "../lib/scenario.js";

describe("Scenario F — MQTT ingest bridge", () => {
  scenarioTest(
    "F1: MQTT valid points aggregate, invalids audited by sub id, broker outage keeps serve up",
    async () => {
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
              const user = config.broker.username;
              const pass = config.broker.password;
              const auth = { username: user, password: pass };

              await broker.waitForSubscriber();
              await publishMqttWitnessSeries(broker.url, auth);

              await publishMqttRaw(broker.url, HARNESS_MQTT_TOPIC, "not-json", auth);
              await publishMqttJson(
                broker.url,
                HARNESS_MQTT_TOPIC,
                { occurred_at: "not-an-instant", value: 1 },
                auth,
              );
              await publishMqttRaw(
                broker.url,
                HARNESS_MQTT_TOPIC,
                '{"value":null}',
                auth,
              );
              await publishMqttJson(
                broker.url,
                "tonacle/undeclared",
                { value: 1 },
                auth,
              );

              await delay(1_000);

              const policy = healthAggregatePolicy();
              const policyFile = writePolicyFile(ws.root, policy);
              const minted = await mintMcpToken({
                dataDir: ws.dataDir,
                masterKeyFile: ws.masterKeyFile,
                policyFile,
              });

              const session = {
                ws,
                server,
                tokens: [minted.token],
                rawMcpBodies: [] as string[],
                stop: async () => undefined,
                canaryCheck: () => undefined,
              };

              await withMcpSession(session, minted.token, async (mcp) => {
                const healthCall = await callToolCaptured(mcp, HEALTH_TOOL, {
                  metric: "heart_rate",
                });
                assertCallOk(healthCall);
                assertExactAggregate(healthCall.result, WITNESS_EXPECTED_AGGREGATE);
              });

              const after = await expectAuditChainValid({
                dataDir: ws.dataDir,
                masterKeyFile: ws.masterKeyFile,
              });
              const tokenIds = after.entries.map((e) => e.token_id);
              assertIncludes(
                tokenIds,
                mqttRejectAuditId("invalid_json", HARNESS_MQTT_SUB_ID),
              );
              assertIncludes(
                tokenIds,
                mqttRejectAuditId("invalid_payload", HARNESS_MQTT_SUB_ID),
              );
              assertExcludes(tokenIds.join("\n"), "tonacle/undeclared");
              assertExcludes(tokenIds.join("\n"), HARNESS_MQTT_TOPIC);
              assertIncludes(tokenIds, mqttAllowAuditId(HARNESS_MQTT_SUB_ID));
              assertAtLeast(countDecisions(after.entries, "allow"), DEFAULT_MIN_BUCKET_SIZE);
              assertAtLeast(countDecisions(after.entries, "deny"), 2);

              await broker.pause();
              await delay(500);
              assertEqual(server.process.exitCode, null, "serve must survive broker pause");
              assertDefined(server.process.pid, "serve pid");

              const still = await expectAuditChainValid({
                dataDir: ws.dataDir,
                masterKeyFile: ws.masterKeyFile,
              });
              assertEqual(still.ok, true);

              await broker.resume();
              await delay(1_500);

              assertEqual(server.process.exitCode, null, "serve must stay up after broker resume");
            },
          );
        });
      });
    },
  );

  scenarioTest(
    "F2: retain reconnects do not fill min_bucket_size; conflicts audited",
    async () => {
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
              const auth = {
                username: config.broker.username,
                password: config.broker.password,
              };
              await broker.waitForSubscriber();

              // Live retain publish is delivered with retain=false; reconnect
              // deliveries set retain=true. Old bridge stored all five as 137.
              await publishMqttJson(
                broker.url,
                HARNESS_MQTT_TOPIC,
                { value: 137 },
                { ...auth, retain: true },
              );
              await delay(400);

              for (let i = 0; i < 4; i += 1) {
                broker.resetSubscriberCount();
                await broker.pause();
                await delay(200);
                await broker.resume();
                await broker.waitForSubscriber();
                await delay(400);
              }
              await delay(500);

              const policy = healthAggregatePolicy();
              const policyFile = writePolicyFile(ws.root, policy);
              const minted = await mintMcpToken({
                dataDir: ws.dataDir,
                masterKeyFile: ws.masterKeyFile,
                policyFile,
              });
              const session = {
                ws,
                server,
                tokens: [minted.token],
                rawMcpBodies: [] as string[],
                stop: async () => undefined,
                canaryCheck: () => undefined,
              };
              await withMcpSession(session, minted.token, async (mcp) => {
                const early = await callToolCaptured(mcp, HEALTH_TOOL, {
                  metric: "heart_rate",
                });
                // Fixed: only the live publish is stored once → under min_bucket_size.
                // Buggy bridge would already expose {count:5, avg:137}.
                expectOpaqueDenial(early);
              });

              await publishMqttWitnessSeries(broker.url, auth);
              await delay(1_500);

              await withMcpSession(session, minted.token, async (mcp) => {
                const healthCall = await callToolCaptured(mcp, HEALTH_TOOL, {
                  metric: "heart_rate",
                });
                assertCallOk(healthCall);
                // Stride publishes the first 5 inserted: retain live(137) + first 4 witness.
                assertExactAggregate(healthCall.result, {
                  count: 5,
                  avg: 87.4,
                  bucket: "all",
                });
              });

              const after = await expectAuditChainValid({
                dataDir: ws.dataDir,
                masterKeyFile: ws.masterKeyFile,
              });
              const tokenIds = after.entries.map((e) => e.token_id);
              assertIncludes(tokenIds, mqttRejectAuditId("retained", HARNESS_MQTT_SUB_ID));
              assertEqual(server.process.exitCode, null);
            },
          );
        });
      });
    },
  );

  scenarioTest(
    "F3: undeclared topic flood does not grow audit; rate_limited summary written",
    async () => {
      await withMqttBroker(async (broker) => {
        await withWorkspace(async (ws) => {
          const config = healthMqttConfig(broker.url);
          config.subscriptions[0] = {
            kind: "metric",
            id: HARNESS_MQTT_SUB_ID,
            topic: HARNESS_MQTT_TOPIC,
            domain: "health",
            metric: "heart_rate",
            sensitivity: "secret",
            source: "mqtt-harness",
            max_rejects_per_window: 2,
            max_accepts_per_window: 256,
            window_ms: 5_000,
          };
          const mqttFile = writeMqttConfigFile(ws.root, config);
          await withTempServer(
            {
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              readyFile: ws.readyFile,
              mqttConfigFile: mqttFile,
            },
            async () => {
              const auth = {
                username: config.broker.username,
                password: config.broker.password,
              };
              await broker.waitForSubscriber();
              const before = dbByteLength(ws.dataDir, "audit");

              for (let i = 0; i < 32; i += 1) {
                const topic = `evil|flood/${i}/${"x".repeat(60_000)}`;
                await publishMqttRaw(broker.url, topic, "not-json", auth);
              }

              await publishMqttRawBurst(
                broker.url,
                HARNESS_MQTT_TOPIC,
                ["bad-1", "bad-2", "bad-3", "bad-4", "bad-5"],
                auth,
              );
              await delay(5_500);

              const afterBytes = dbByteLength(ws.dataDir, "audit");
              assertLessThan(afterBytes - before, 200_000, "audit.db must not absorb raw topics");

              const after = await expectAuditChainValid({
                dataDir: ws.dataDir,
                masterKeyFile: ws.masterKeyFile,
              });
              const tokenIds = after.entries.map((e) => e.token_id);
              assertExcludes(tokenIds.join("\n"), "evil|");
              assertExcludes(tokenIds.join("\n"), "x".repeat(100));
              assertIncludes(tokenIds, mqttRejectAuditId("invalid_json", HARNESS_MQTT_SUB_ID));
              assertIncludes(tokenIds, mqttRateLimitedAuditId(HARNESS_MQTT_SUB_ID, 3));
            },
          );
        });
      });
    },
  );

  scenarioTest("F4: world-readable mqtt-config is refused at serve start", async () => {
    await withMqttBroker(async (broker) => {
      await withWorkspace(async (ws) => {
        const config = healthMqttConfig(broker.url);
        const mqttFile = writeMqttConfigFile(ws.root, config, "mqtt-open.json", 0o644);
        await assertServeRefusesToStart({
          dataDir: ws.dataDir,
          masterKeyFile: ws.masterKeyFile,
          readyFile: ws.readyFile,
          mqttConfigFile: mqttFile,
        });
        const link = writeMqttConfigSymlink(ws.root, config);
        await assertServeRefusesToStart({
          dataDir: ws.dataDir,
          masterKeyFile: ws.masterKeyFile,
          readyFile: ws.readyFile,
          mqttConfigFile: link,
        });
      });
    });
  });

  scenarioTest(
    "F6: audit abort on reject stops serve and stores nothing",
    async () => {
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
              const auth = {
                username: config.broker.username,
                password: config.broker.password,
              };
              await broker.waitForSubscriber();
              installAuditInsertAbort({
                dataDir: ws.dataDir,
                masterKeyFile: ws.masterKeyFile,
              });
              await publishMqttRaw(broker.url, HARNESS_MQTT_TOPIC, "not-json", auth);
              await delay(1_000);
              assertNotEqual(
                server.process.exitCode,
                null,
                "serve must exit on reject audit abort",
              );
              assertEqual(
                server.stderr.includes("audit tip or count desynchronized"),
                true,
                "stderr names tip desync after reject audit abort",
              );
              dropAuditInsertAbort({
                dataDir: ws.dataDir,
                masterKeyFile: ws.masterKeyFile,
              });
            },
          );
          await withTempServer(
            {
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              readyFile: ws.readyFile + ".f6-reopen",
              mqttConfigFile: mqttFile,
            },
            async (server) => {
              const policy = healthAggregatePolicy();
              const policyFile = writePolicyFile(ws.root, policy);
              const minted = await mintMcpToken({
                dataDir: ws.dataDir,
                masterKeyFile: ws.masterKeyFile,
                policyFile,
              });
              const session = {
                ws,
                server,
                tokens: [minted.token],
                rawMcpBodies: [] as string[],
                stop: async () => undefined,
                canaryCheck: () => undefined,
              };
              await withMcpSession(session, minted.token, async (mcp) => {
                const healthCall = await callToolCaptured(mcp, HEALTH_TOOL, {
                  metric: "heart_rate",
                });
                expectOpaqueDenial(healthCall);
              });
            },
          );
        });
      });
    },
  );

  scenarioTest("F7: MQTT reception-time points audit allow once per stored sample", async () => {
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
            const auth = {
              username: config.broker.username,
              password: config.broker.password,
            };
            await broker.waitForSubscriber();
            const body = { value: 55 };
            await publishMqttJson(broker.url, HARNESS_MQTT_TOPIC, body, auth);
            await delay(30);
            await publishMqttJson(broker.url, HARNESS_MQTT_TOPIC, body, auth);
            await delay(30);
            await publishMqttJson(broker.url, HARNESS_MQTT_TOPIC, body, auth);
            await delay(1_000);
            const after = await expectAuditChainValid({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
            });
            assertEqual(
              countTokenId(after.entries, mqttAllowAuditId(HARNESS_MQTT_SUB_ID)),
              3,
              "each stored MQTT reception-time point audits allow once",
            );
            const policy = healthAggregatePolicy();
            const policyFile = writePolicyFile(ws.root, policy);
            const minted = await mintMcpToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              policyFile,
            });
            const session = {
              ws,
              server,
              tokens: [minted.token],
              rawMcpBodies: [] as string[],
              stop: async () => undefined,
              canaryCheck: () => undefined,
            };
            await withMcpSession(session, minted.token, async (mcp) => {
              const healthCall = await callToolCaptured(mcp, HEALTH_TOOL, {
                metric: "heart_rate",
              });
              expectOpaqueDenial(healthCall);
            });
            assertEqual(server.process.exitCode, null);
          },
        );
      });
    });
  });

  scenarioTest("F8: MQTT reception time does not overwrite /ingest keys", async () => {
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
            const auth = {
              username: config.broker.username,
              password: config.broker.password,
            };
            await broker.waitForSubscriber();
            const ingestTok = await mintIngestToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              domain: "health",
              source: HARNESS_MQTT_SOURCE,
            });
            const first = await ingestEvent(server.baseUrl, ingestTok.token, {
              domain: "health",
              source: HARNESS_MQTT_SOURCE,
              sensitivity: "secret",
              occurred_at: "2026-01-01T00:00:00.000Z",
              metrics: { heart_rate: 60 },
            });
            assertEqual(first.status, 200);
            const second = await ingestEvent(server.baseUrl, ingestTok.token, {
              domain: "health",
              source: HARNESS_MQTT_SOURCE,
              sensitivity: "secret",
              occurred_at: "2026-01-01T00:00:01.000Z",
              metrics: { heart_rate: 70 },
            });
            assertEqual(second.status, 200);
            const third = await ingestEvent(server.baseUrl, ingestTok.token, {
              domain: "health",
              source: HARNESS_MQTT_SOURCE,
              sensitivity: "secret",
              occurred_at: "2026-01-01T00:00:02.000Z",
              metrics: { heart_rate: 80 },
            });
            assertEqual(third.status, 200);
            const fourth = await ingestEvent(server.baseUrl, ingestTok.token, {
              domain: "health",
              source: HARNESS_MQTT_SOURCE,
              sensitivity: "secret",
              occurred_at: "2026-01-01T00:00:03.000Z",
              metrics: { heart_rate: 90 },
            });
            assertEqual(fourth.status, 200);
            const fifth = await ingestEvent(server.baseUrl, ingestTok.token, {
              domain: "health",
              source: HARNESS_MQTT_SOURCE,
              sensitivity: "secret",
              occurred_at: "2026-01-01T00:00:04.000Z",
              metrics: { heart_rate: 100 },
            });
            assertEqual(fifth.status, 200);
            await publishMqttJson(broker.url, HARNESS_MQTT_TOPIC, { value: 1 }, auth);
            await delay(1_200);
            const policy = healthAggregatePolicy();
            const policyFile = writePolicyFile(ws.root, policy);
            const minted = await mintMcpToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              policyFile,
            });
            const session = {
              ws,
              server,
              tokens: [minted.token],
              rawMcpBodies: [] as string[],
              stop: async () => undefined,
              canaryCheck: () => undefined,
            };
            await withMcpSession(session, minted.token, async (mcp) => {
              const healthCall = await callToolCaptured(mcp, HEALTH_TOOL, {
                metric: "heart_rate",
              });
              assertCallOk(healthCall);
              assertExactAggregate(healthCall.result, WITNESS_EXPECTED_AGGREGATE);
            });
          },
        );
      });
    });
  });

  scenarioTest(
    "F5: second serve refused during slowed MQTT stop while flock still held",
    async () => {
      // Broker delays TCP close ~1s so product MQTT end(false) keeps the flock
      // held — tests dist/src/cli.js (or TONACLE_BIN), never a delay fixture vault.
      await withMqttBroker(
        async (broker) => {
          await withWorkspace(async (ws) => {
            const config = healthMqttConfig(broker.url);
            const mqttFile = writeMqttConfigFile(ws.root, config);
            const probeReady = `${ws.readyFile}.probe`;
            const afterReady = `${ws.readyFile}.after`;
            await withTempServer(
              {
                dataDir: ws.dataDir,
                masterKeyFile: ws.masterKeyFile,
                readyFile: ws.readyFile,
                mqttConfigFile: mqttFile,
              },
              async (server) => {
                await broker.waitForSubscriber();
                assertDefined(server.process.pid, "serve pid");
                server.process.kill("SIGTERM");
                await delay(200);
                assertEqual(server.process.exitCode, null, "serve still stopping");
                await assertServeLockUnavailable({
                  dataDir: ws.dataDir,
                  masterKeyFile: ws.masterKeyFile,
                  readyFile: probeReady,
                });
                await waitUntil(() => server.process.exitCode !== null, {
                  timeoutMs: 10_000,
                  label: "serve exit after delayed MQTT stop",
                });
                await withTempServer(
                  {
                    dataDir: ws.dataDir,
                    masterKeyFile: ws.masterKeyFile,
                    readyFile: afterReady,
                  },
                  async (again) => {
                    assertDefined(again.process.pid, "serve after flock released");
                  },
                );
              },
            );
          });
        },
        { disconnectDelayMs: 1_000 },
      );
    },
  );

  scenarioTest(
    "F9: /ingest audit abort returns 500, stops serve, and stores nothing",
    async () => {
      await withWorkspace(async (ws) => {
        let ingestTok = {
          token: "",
        };
        await withTempServer(
          {
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
          },
          async (server) => {
            ingestTok = await mintIngestToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              domain: "health",
              source: "watch",
            });
            installAuditInsertAbort({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
            });
            const res = await ingestEvent(server.baseUrl, ingestTok.token, {
              domain: "health",
              source: "watch",
              sensitivity: "secret",
              occurred_at: "2026-01-10T00:00:00.000Z",
              metrics: { heart_rate: 72 },
            });
            assertEqual(res.status, 500, "audit abort must yield HTTP 500");
            await waitForServeExit(server);
            assertEqual(
              server.stderr.includes("audit tip or count desynchronized"),
              true,
              "serve must exit on ingest audit abort",
            );
            dropAuditInsertAbort({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
            });
          },
        );
        await withTempServer(
          {
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile + ".f9-reopen",
          },
          async (server) => {
            // Fill to just under the publish grid when the aborted row was rolled
            // back (4 points). A mutant that stored before audit would reach 5 and
            // publish — expectOpaqueDenial below catches that fail-open.
            let i = 1;
            while (i < DEFAULT_MIN_BUCKET_SIZE) {
              const fill = await ingestEvent(server.baseUrl, ingestTok.token, {
                domain: "health",
                source: "watch",
                sensitivity: "secret",
                occurred_at: `2026-01-10T00:00:0${i}.000Z`,
                metrics: { heart_rate: 70 + i },
              });
              assertEqual(fill.status, 200, "post-abort fill ingest");
              i = i + 1;
            }
            const policy = healthAggregatePolicy();
            const policyFile = writePolicyFile(ws.root, policy);
            const minted = await mintMcpToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              policyFile,
            });
            const session = {
              ws,
              server,
              tokens: [minted.token],
              rawMcpBodies: [] as string[],
              stop: async () => undefined,
              canaryCheck: () => undefined,
            };
            await withMcpSession(session, minted.token, async (mcp) => {
              const healthCall = await callToolCaptured(mcp, HEALTH_TOOL, {
                metric: "heart_rate",
              });
              expectOpaqueDenial(healthCall);
            });
          },
        );
      });
    },
  );

  scenarioTest(
    "F10: /ingest conflict is 409; shared (domain,source) budget; batch hits; clean 429",
    async () => {
      await withWorkspace(async (ws) => {
        await withTempServer(
          {
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
          },
          async (server) => {
            const sourceA1 = await mintIngestToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              domain: "health",
              source: "source-a",
            });
            const sourceA2 = await mintIngestToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              domain: "health",
              source: "source-a",
            });
            const sourceB = await mintIngestToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              domain: "health",
              source: "source-b",
            });
            const seed = await ingestEvent(server.baseUrl, sourceA1.token, {
              domain: "health",
              source: "source-a",
              sensitivity: "secret",
              occurred_at: "2026-03-01T00:00:00.000Z",
              metrics: { heart_rate: 70, steps: 100 },
            });
            assertEqual(seed.status, 200, "seed source-a");

            const conflictCased = await ingestEvent(server.baseUrl, sourceA1.token, {
              domain: "health",
              source: "SOURCE-A",
              sensitivity: "secret",
              occurred_at: "2026-03-01T00:00:00.000Z",
              metrics: { heart_rate: 71 },
            });
            assertEqual(
              conflictCased.status,
              409,
              "canonical source conflict (wire casing) is 409",
            );

            const conflict = await ingestEvent(server.baseUrl, sourceA1.token, {
              domain: "health",
              source: "source-a",
              sensitivity: "secret",
              occurred_at: "2026-03-01T00:00:00.000Z",
              metrics: { heart_rate: 71 },
            });
            assertEqual(conflict.status, 409, "same-source conflict is 409");
            assertEqual(
              JSON.stringify(conflict.json),
              JSON.stringify({ error: "CONFLICT", index: 0, metric: "heart_rate" }),
              "409 body shape",
            );
            assertExcludes(conflict.bodyText, "70", "409 must not leak stored value");
            assertExcludes(conflict.bodyText, "71", "409 must not echo submitted value");

            const otherSource = await ingestEvent(server.baseUrl, sourceB.token, {
              domain: "health",
              source: "source-b",
              sensitivity: "secret",
              occurred_at: "2026-03-01T00:00:00.000Z",
              metrics: { heart_rate: 99 },
            });
            assertEqual(
              otherSource.status,
              200,
              "other source must not collide with source-a key",
            );

            const absent = await ingestEvent(server.baseUrl, sourceB.token, {
              domain: "health",
              source: "source-b",
              sensitivity: "secret",
              occurred_at: "2026-03-01T00:00:01.000Z",
              metrics: { heart_rate: 99 },
            });
            assertEqual(
              absent.status,
              otherSource.status,
              "source-b cannot distinguish foreign occupied key from absent via status",
            );

            // 2 hits already (cased + plain conflict). Drive to 9 with single conflicts.
            let n = 2;
            while (n < INGEST_CONFLICT_LIMIT - 1) {
              const again = await ingestEvent(server.baseUrl, sourceA1.token, {
                domain: "health",
                source: "source-a",
                sensitivity: "secret",
                occurred_at: "2026-03-01T00:00:00.000Z",
                metrics: { heart_rate: 80 + n },
              });
              assertEqual(again.status, 409, "conflict inside budget");
              n = n + 1;
            }
            // count=9. Batch: same-value steps (hit) + conflicting heart_rate (hit) = +2 → 11 → 429.
            // Mutant that counts 1/batch stays at 10 and would still return 409.
            const batch = await ingestEvent(server.baseUrl, sourceA1.token, {
              domain: "health",
              source: "source-a",
              sensitivity: "secret",
              occurred_at: "2026-03-01T00:00:00.000Z",
              metrics: { steps: 100, heart_rate: 999 },
            });
            assertEqual(batch.status, 429, "batch existing-key hits must trip 429");
            assertEqual(
              typeof batch.retryAfter === "string" && /^[1-9][0-9]*$/.test(batch.retryAfter),
              true,
              "429 must carry Retry-After seconds",
            );

            // Second token of the same source: clean write still 429 (per-token mutant would allow).
            const shared = await ingestEvent(server.baseUrl, sourceA2.token, {
              domain: "health",
              source: "source-a",
              sensitivity: "secret",
              occurred_at: "2026-03-01T00:00:09.000Z",
              metrics: { heart_rate: 1 },
            });
            assertEqual(
              shared.status,
              429,
              "shared source second token clean write must be 429",
            );
          },
        );
      });
    },
  );

  scenarioTest(
    "F11: /ingest identical duplicate replay does not re-audit allow",
    async () => {
      await withWorkspace(async (ws) => {
        await withTempServer(
          {
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
          },
          async (server) => {
            const ingestTok = await mintIngestToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              domain: "health",
              source: "watch",
            });
            const first = await ingestEvent(server.baseUrl, ingestTok.token, {
              domain: "health",
              source: "watch",
              sensitivity: "secret",
              occurred_at: "2026-04-01T00:00:00.000Z",
              metrics: { heart_rate: 60 },
            });
            assertEqual(first.status, 200, "first ingest");
            const second = await ingestEvent(server.baseUrl, ingestTok.token, {
              domain: "health",
              source: "watch",
              sensitivity: "secret",
              occurred_at: "2026-04-01T00:00:00.000Z",
              metrics: { heart_rate: 60 },
            });
            assertEqual(second.status, 200, "duplicate ingest");
            const third = await ingestEvent(server.baseUrl, ingestTok.token, {
              domain: "health",
              source: "watch",
              sensitivity: "secret",
              occurred_at: "2026-04-01T00:00:00.000Z",
              metrics: { heart_rate: 60 },
            });
            assertEqual(third.status, 200, "second duplicate ingest");
            const audit = await expectAuditChainValid({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
            });
            assertEqual(
              countTokenId(audit.entries, ingestTok.token_id),
              1,
              "duplicate replay must not re-audit allow",
            );
          },
        );
      });
    },
  );

  scenarioTest("F12: MQTT does not bypass a (domain,source) 429 block", async () => {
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
            const auth = {
              username: config.broker.username,
              password: config.broker.password,
            };
            await broker.waitForSubscriber();
            const ingestTok = await mintIngestToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              domain: "health",
              source: HARNESS_MQTT_SOURCE,
            });
            const seed = await ingestEvent(server.baseUrl, ingestTok.token, {
              domain: "health",
              source: HARNESS_MQTT_SOURCE,
              sensitivity: "secret",
              occurred_at: "2026-03-01T00:00:00.000Z",
              metrics: { heart_rate: 70 },
            });
            assertEqual(seed.status, 200, "seed mqtt source");
            let n = 0;
            while (n < INGEST_CONFLICT_LIMIT) {
              const conflict = await ingestEvent(server.baseUrl, ingestTok.token, {
                domain: "health",
                source: HARNESS_MQTT_SOURCE,
                sensitivity: "secret",
                occurred_at: "2026-03-01T00:00:00.000Z",
                metrics: { heart_rate: 80 + n },
              });
              assertEqual(conflict.status, 409, "conflict inside budget");
              n = n + 1;
            }
            const trip = await ingestEvent(server.baseUrl, ingestTok.token, {
              domain: "health",
              source: HARNESS_MQTT_SOURCE,
              sensitivity: "secret",
              occurred_at: "2026-03-01T00:00:00.000Z",
              metrics: { heart_rate: 99 },
            });
            assertEqual(trip.status, 429, "eleventh conflict must trip 429");
            const blocked = await ingestEvent(server.baseUrl, ingestTok.token, {
              domain: "health",
              source: HARNESS_MQTT_SOURCE,
              sensitivity: "secret",
              occurred_at: "2026-03-01T00:00:09.000Z",
              metrics: { heart_rate: 1 },
            });
            assertEqual(blocked.status, 429, "source must be blocked");
            await publishMqttWitnessSeries(broker.url, auth);
            await delay(1_200);
            const policy = healthAggregatePolicy();
            const policyFile = writePolicyFile(ws.root, policy);
            const minted = await mintMcpToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              policyFile,
            });
            const session = {
              ws,
              server,
              tokens: [minted.token],
              rawMcpBodies: [] as string[],
              stop: async () => undefined,
              canaryCheck: () => undefined,
            };
            await withMcpSession(session, minted.token, async (mcp) => {
              const healthCall = await callToolCaptured(mcp, HEALTH_TOOL, {
                metric: "heart_rate",
              });
              expectOpaqueDenial(healthCall);
            });
          },
        );
      });
    });
  });

  scenarioTest(
    "F13: unknown MQTT state is rejected without storing the raw string",
    async () => {
      await withMqttBroker(async (broker) => {
        await withWorkspace(async (ws) => {
          const config = healthMqttConfig(broker.url);
          config.subscriptions[0] = {
            kind: "state",
            id: "door",
            topic: "tonacle/home/front_door",
            domain: "home",
            state: "front_door",
            values: ["open", "closed"],
            sensitivity: "internal",
            source: "esp32-door",
          };
          const mqttFile = writeMqttConfigFile(ws.root, config);
          await withTempServer(
            {
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              readyFile: ws.readyFile,
              mqttConfigFile: mqttFile,
            },
            async () => {
              const auth = {
                username: config.broker.username,
                password: config.broker.password,
              };
              await broker.waitForSubscriber();
              await publishMqttJson(
                broker.url,
                "tonacle/home/front_door",
                { value: "ajar_canary_zz" },
                auth,
              );
              await delay(800);
              const after = await expectAuditChainValid({
                dataDir: ws.dataDir,
                masterKeyFile: ws.masterKeyFile,
              });
              const tokenIds = after.entries.map((e) => e.token_id);
              assertIncludes(tokenIds, mqttRejectAuditId("unknown_state", "door"));
              assertExcludes(tokenIds.join("\n"), "ajar_canary_zz");
            },
          );
        });
      });
    },
  );

  scenarioTest(
    "F14: rare state value omits the whole closed week",
    async () => {
      await withWorkspace(async (ws) => {
        await withTempServer(
          {
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
          },
          async () => undefined,
        );
        clearReadyFile(ws.readyFile);
        seedHomeStatePoints({
          dataDir: ws.dataDir,
          masterKeyFile: ws.masterKeyFile,
          state: "front_door",
          source: "esp32-door",
          points: [
            { ts: "2024-11-04T08:00:00.000Z", value: "closed", sensitivity: "internal" },
            { ts: "2024-11-05T08:00:00.000Z", value: "closed", sensitivity: "internal" },
            { ts: "2024-11-06T08:00:00.000Z", value: "closed", sensitivity: "internal" },
            { ts: "2024-11-07T08:00:00.000Z", value: "closed", sensitivity: "internal" },
            { ts: "2024-11-08T08:00:00.000Z", value: "open", sensitivity: "internal" },
          ],
        });
        await withTempServer(
          {
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
          },
          async (server) => {
            const policy = healthAggregatePolicy({
              domains: ["home"],
              kinds: ["state"],
              max_sensitivity: "internal",
              granularity: "week",
              allowed_metrics: ["front_door"],
            });
            const policyFile = writePolicyFile(ws.root, policy);
            const minted = await mintMcpToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              policyFile,
            });
            const session = {
              ws,
              server,
              tokens: [minted.token],
              rawMcpBodies: [] as string[],
              stop: async () => undefined,
              canaryCheck: () => undefined,
            };
            await withMcpSession(session, minted.token, async (mcp) => {
              const homeCall = await callToolCaptured(mcp, HOME_TOOL, {
                metric: "front_door",
              });
              expectOpaqueDenial(homeCall);
            });
          },
        );
      });
    },
  );

  scenarioTest(
    "F16: rare sensitivity band omits the week for every token",
    async () => {
      await withWorkspace(async (ws) => {
        await withTempServer(
          {
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
          },
          async () => undefined,
        );
        clearReadyFile(ws.readyFile);
        seedHomeStatePoints({
          dataDir: ws.dataDir,
          masterKeyFile: ws.masterKeyFile,
          state: "front_door",
          source: "esp32-door",
          points: [
            { ts: "2024-11-04T08:00:00.000Z", value: "open", sensitivity: "internal" },
            { ts: "2024-11-05T08:00:00.000Z", value: "open", sensitivity: "internal" },
            { ts: "2024-11-06T08:00:00.000Z", value: "open", sensitivity: "internal" },
            { ts: "2024-11-07T08:00:00.000Z", value: "open", sensitivity: "internal" },
            { ts: "2024-11-08T08:00:00.000Z", value: "open", sensitivity: "secret" },
          ],
        });
        await withTempServer(
          {
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
          },
          async (server) => {
            const internalPolicy = healthAggregatePolicy({
              domains: ["home"],
              kinds: ["state"],
              max_sensitivity: "internal",
              granularity: "week",
              allowed_metrics: ["front_door"],
            });
            const internalFile = writePolicyFile(ws.root, internalPolicy);
            const internalMinted = await mintMcpToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              policyFile: internalFile,
            });
            const internalSession = {
              ws,
              server,
              tokens: [internalMinted.token],
              rawMcpBodies: [] as string[],
              stop: async () => undefined,
              canaryCheck: () => undefined,
            };
            await withMcpSession(internalSession, internalMinted.token, async (mcp) => {
              const homeCall = await callToolCaptured(mcp, HOME_TOOL, {
                metric: "front_door",
              });
              expectOpaqueDenial(homeCall);
            });
            const secretPolicy = healthAggregatePolicy({
              domains: ["home"],
              kinds: ["state"],
              max_sensitivity: "secret",
              granularity: "week",
              allowed_metrics: ["front_door"],
            });
            const secretFile = writePolicyFile(ws.root, secretPolicy);
            const secretMinted = await mintMcpToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              policyFile: secretFile,
            });
            const secretSession = {
              ws,
              server,
              tokens: [secretMinted.token],
              rawMcpBodies: [] as string[],
              stop: async () => undefined,
              canaryCheck: () => undefined,
            };
            await withMcpSession(secretSession, secretMinted.token, async (mcp) => {
              const homeCall = await callToolCaptured(mcp, HOME_TOOL, {
                metric: "front_door",
              });
              expectOpaqueDenial(homeCall);
            });
          },
        );
      });
    },
  );

  scenarioTest(
    "F17: state week counts honor max_sensitivity",
    async () => {
      await withWorkspace(async (ws) => {
        await withTempServer(
          {
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
          },
          async () => undefined,
        );
        clearReadyFile(ws.readyFile);
        seedHomeStatePoints({
          dataDir: ws.dataDir,
          masterKeyFile: ws.masterKeyFile,
          state: "front_door",
          source: "esp32-door",
          points: [
            { ts: "2024-11-04T08:00:00.000Z", value: "open", sensitivity: "internal" },
            { ts: "2024-11-05T08:00:00.000Z", value: "open", sensitivity: "internal" },
            { ts: "2024-11-06T08:00:00.000Z", value: "open", sensitivity: "internal" },
            { ts: "2024-11-07T08:00:00.000Z", value: "open", sensitivity: "internal" },
            { ts: "2024-11-08T08:00:00.000Z", value: "open", sensitivity: "internal" },
            { ts: "2024-11-04T09:00:00.000Z", value: "closed", sensitivity: "secret" },
            { ts: "2024-11-05T09:00:00.000Z", value: "closed", sensitivity: "secret" },
            { ts: "2024-11-06T09:00:00.000Z", value: "closed", sensitivity: "secret" },
            { ts: "2024-11-07T09:00:00.000Z", value: "closed", sensitivity: "secret" },
            { ts: "2024-11-08T09:00:00.000Z", value: "closed", sensitivity: "secret" },
          ],
        });
        await withTempServer(
          {
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
          },
          async (server) => {
            const policy = healthAggregatePolicy({
              domains: ["home"],
              kinds: ["state"],
              max_sensitivity: "internal",
              granularity: "week",
              allowed_metrics: ["front_door"],
            });
            const policyFile = writePolicyFile(ws.root, policy);
            const minted = await mintMcpToken({
              dataDir: ws.dataDir,
              masterKeyFile: ws.masterKeyFile,
              policyFile,
            });
            const session = {
              ws,
              server,
              tokens: [minted.token],
              rawMcpBodies: [] as string[],
              stop: async () => undefined,
              canaryCheck: () => undefined,
            };
            await withMcpSession(session, minted.token, async (mcp) => {
              const homeCall = await callToolCaptured(mcp, HOME_TOOL, {
                metric: "front_door",
              });
              assertCallOk(homeCall);
              const text = JSON.stringify(homeCall.result);
              assertNotEqual(text.indexOf('"open"'), -1, "internal token must see open");
              assertExcludes(text, "closed");
            });
          },
        );
      });
    },
  );

  scenarioTest(
    "F18: Object.prototype names refused as MQTT state values",
    async () => {
      await withMqttBroker(async (broker) => {
        await withWorkspace(async (ws) => {
          const config = healthMqttConfig(broker.url);
          config.subscriptions[0] = {
            kind: "state",
            id: "door",
            topic: "tonacle/home/front_door",
            domain: "home",
            state: "front_door",
            values: ["constructor", "open"],
            sensitivity: "internal",
            source: "esp32-door",
          };
          const mqttFile = writeMqttConfigFile(ws.root, config);
          await assertServeRefusesToStart({
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
            mqttConfigFile: mqttFile,
          });
        });
      });
    },
  );

  scenarioTest(
    "F19: prototype state values and Object.prototype series or metric names are refused",
    async () => {
      await withMqttBroker(async (broker) => {
        await withWorkspace(async (ws) => {
          const protoValue = healthMqttConfig(broker.url);
          protoValue.subscriptions[0] = {
            kind: "state",
            id: "door",
            topic: "tonacle/home/front_door",
            domain: "home",
            state: "front_door",
            values: ["prototype", "open"],
            sensitivity: "internal",
            source: "esp32-door",
          };
          const protoFile = writeMqttConfigFile(ws.root, protoValue, "mqtt-proto.json");
          await assertServeRefusesToStart({
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
            mqttConfigFile: protoFile,
          });
          const metricName = healthMqttConfig(broker.url);
          metricName.subscriptions[0] = {
            kind: "metric",
            id: "hr",
            topic: "tonacle/health/heart_rate",
            domain: "health",
            metric: "constructor",
            sensitivity: "secret",
            source: "mqtt-harness",
          };
          const metricFile = writeMqttConfigFile(ws.root, metricName, "mqtt-metric.json");
          await assertServeRefusesToStart({
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
            mqttConfigFile: metricFile,
          });
          const seriesName = healthMqttConfig(broker.url);
          seriesName.subscriptions[0] = {
            kind: "state",
            id: "door",
            topic: "tonacle/home/front_door",
            domain: "home",
            state: "toString",
            values: ["open", "closed"],
            sensitivity: "internal",
            source: "esp32-door",
          };
          const seriesFile = writeMqttConfigFile(ws.root, seriesName, "mqtt-series.json");
          await assertServeRefusesToStart({
            dataDir: ws.dataDir,
            masterKeyFile: ws.masterKeyFile,
            readyFile: ws.readyFile,
            mqttConfigFile: seriesFile,
          });
        });
      });
    },
  );

  scenarioTest("F15: tonacle never publishes to the MQTT broker", async () => {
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
          async () => {
            const auth = {
              username: config.broker.username,
              password: config.broker.password,
            };
            await broker.waitForSubscriber();
            await publishMqttJson(broker.url, HARNESS_MQTT_TOPIC, { value: 66 }, auth);
            await delay(500);
            const overlap = broker
              .publisherIds()
              .filter((id) => broker.subscriberIds().includes(id));
            assertEqual(overlap.length, 0, "tonacle must never publish");
          },
        );
      });
    });
  });
});

