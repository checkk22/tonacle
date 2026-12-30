import {
  DEFAULT_MIN_BUCKET_SIZE,
  HEALTH_TOOL,
  WITNESS_EXPECTED_AGGREGATE,
  assertAtLeast,
  assertCallOk,
  assertDefined,
  assertEqual,
  assertExactAggregate,
  assertIncludes,
  callToolCaptured,
  countDecisions,
  delay,
  describe,
  expectAuditChainValid,
  healthAggregatePolicy,
  healthMqttConfig,
  HARNESS_MQTT_TOPIC,
  mintMcpToken,
  mqttAllowAuditId,
  mqttRejectAuditId,
  publishMqttJson,
  publishMqttRaw,
  publishMqttWitnessSeries,
  scenarioTest,
  waitUntil,
  withMcpSession,
  withMqttBroker,
  withTempServer,
  withWorkspace,
  writeMqttConfigFile,
  writePolicyFile,
} from "../lib/scenario.js";

describe("Scenario E — MQTT ingest bridge", () => {
  scenarioTest(
    "E1: MQTT valid points aggregate, invalids audited, broker outage keeps serve up",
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
                '{"occurred_at":"2026-01-01T00:00:00.000Z","value":null}',
                auth,
              );
              await publishMqttJson(
                broker.url,
                "tonacle/undeclared",
                { occurred_at: "2026-01-01T00:00:00.000Z", value: 1 },
                auth,
              );

              const allowId = mqttAllowAuditId(HARNESS_MQTT_TOPIC);
              await waitUntil(
                async () => {
                  const audit = await expectAuditChainValid({
                    dataDir: ws.dataDir,
                    masterKeyFile: ws.masterKeyFile,
                  });
                  const allows = audit.entries.filter((e) => e.token_id === allowId);
                  return allows.length >= DEFAULT_MIN_BUCKET_SIZE;
                },
                { timeoutMs: 15_000, label: "mqtt allow audits" },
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
                mqttRejectAuditId("invalid_json", HARNESS_MQTT_TOPIC),
              );
              assertIncludes(
                tokenIds,
                mqttRejectAuditId("invalid_payload", HARNESS_MQTT_TOPIC),
              );
              assertIncludes(
                tokenIds,
                mqttRejectAuditId("undeclared_topic", "tonacle/undeclared"),
              );
              assertAtLeast(countDecisions(after.entries, "allow"), DEFAULT_MIN_BUCKET_SIZE);
              assertAtLeast(countDecisions(after.entries, "deny"), 3);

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
});
