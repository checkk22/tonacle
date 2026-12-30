import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MqttSubscription } from "../../src/contracts/mqtt.js";
import { MqttConflictError } from "../../src/contracts/mqtt.js";
import { openVault, type Vault } from "../../src/vault/vault.js";

const NOT_BEFORE = "1969-12-29T00:00:00.000Z";
const sub: MqttSubscription = {
  id: "hr",
  topic: "tonacle/health/heart_rate",
  domain: "health",
  metric: "heart_rate",
  sensitivity: "secret",
  source: "mqtt-unit",
};

let dir: string;
let vault: Vault;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "tonacle-mqtt-ingest-"));
  vault = openVault(path.join(dir, "vault"), Buffer.from("unit-test-master"));
});
afterEach(() => {
  vault.close();
  rmSync(dir, { recursive: true, force: true });
});

const stored = () =>
  vault.store.metricStats(
    vault.store.handle("health"),
    "heart_rate",
    ["secret"],
    NOT_BEFORE,
  ).count;

describe("MQTT ingestMqttPoint", () => {
  it("dedupes identical (source, metric, occurred_at) and rejects conflicts", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    await expect(vault.ingestMqttPoint(sub, at, 137)).resolves.toBe("imported");
    await expect(vault.ingestMqttPoint(sub, at, 137)).resolves.toBe("skipped");
    await expect(vault.ingestMqttPoint(sub, at, 138)).rejects.toBeInstanceOf(MqttConflictError);
    expect(stored()).toBe(1);
  });

  it("stores nothing when the allow-audit write fails", async () => {
    vault.audit.appendNow = () => {
      throw new Error("audit down");
    };
    await expect(
      vault.ingestMqttPoint(sub, "2026-01-01T00:00:00.000Z", 1),
    ).rejects.toThrow(/audit down/);
    expect(stored()).toBe(0);
  });
});
