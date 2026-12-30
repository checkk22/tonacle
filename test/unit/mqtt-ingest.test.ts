import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUDIT_GENESIS } from "../../src/contracts/audit.js";
import { CONTROL_DB_FILE } from "../../src/contracts/keys.js";
import type { MqttSubscription } from "../../src/contracts/mqtt.js";
import {
  MqttConflictError,
  mqttAllowAuditId,
  mqttRejectAuditId,
} from "../../src/contracts/mqtt.js";
import { deriveControlKey, openSqlCipher } from "../../src/storage/sqlcipher.js";
import { openVault, type Vault } from "../../src/vault/vault.js";

const MASTER = Buffer.from("unit-test-master");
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
let vaultDir: string;
let vault: Vault;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "tonacle-mqtt-ingest-"));
  vaultDir = path.join(dir, "vault");
  vault = openVault(vaultDir, MASTER);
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

function readAnchor(): { entry_count: number; tip_hmac: string; reset_count: number } {
  const db = openSqlCipher(path.join(vaultDir, CONTROL_DB_FILE), deriveControlKey(MASTER), {
    readonly: true,
  });
  try {
    const anchor = db.readAuditAnchor();
    if (anchor === undefined) throw new Error("audit anchor missing");
    return anchor;
  } finally {
    db.close();
  }
}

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

  it("MQTT reject audit advances the control.db anchor like other audited ops", async () => {
    expect(readAnchor()).toEqual({
      entry_count: 0,
      tip_hmac: AUDIT_GENESIS,
      reset_count: 0,
    });

    // Same path as `serve --mqtt-config`: bridge reject → vault.audit.appendNow.
    vault.audit.appendNow({
      decision: "deny",
      token_id: mqttRejectAuditId("invalid_json", sub.id),
      ts: "2026-01-01T00:00:00.000Z",
    });

    const afterReject = readAnchor();
    expect(afterReject.entry_count).toBe(1);
    expect(afterReject.tip_hmac).not.toBe(AUDIT_GENESIS);
    expect(afterReject.reset_count).toBe(0);

    // Allow ingest also advances the same anchor (MQTT allow-audit in import txn).
    await expect(
      vault.ingestMqttPoint(sub, "2026-01-01T00:00:01.000Z", 72),
    ).resolves.toBe("imported");
    const afterAllow = readAnchor();
    expect(afterAllow.entry_count).toBe(2);
    expect(afterAllow.tip_hmac).not.toBe(afterReject.tip_hmac);
  });

  it("shares import_keys with /ingest in both orders", async () => {
    const minted = vault.tokens.mintIngest("health", sub.source);
    const ingest = (occurred_at: string, value: number) =>
      vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: sub.source,
          sensitivity: "secret",
          occurred_at,
          metrics: { heart_rate: value },
        }),
      );
    expect(await ingest("2026-01-01T00:00:00.000Z", 60)).toBe(true);
    await expect(vault.ingestMqttPoint(sub, "2026-01-01T00:00:00.000Z", 60)).resolves.toBe("skipped");
    await expect(vault.ingestMqttPoint(sub, "2026-01-01T00:00:01.000Z", 70)).resolves.toBe("imported");
    expect(await ingest("2026-01-01T00:00:01.000Z", 70)).toBe(true);
    expect(stored()).toBe(2);
  });

  it("audits MQTT allow only on the first stored duplicate", async () => {
    const at = "2026-01-04T00:00:00.000Z";
    await expect(vault.ingestMqttPoint(sub, at, 55)).resolves.toBe("imported");
    await expect(vault.ingestMqttPoint(sub, at, 55)).resolves.toBe("skipped");
    await expect(vault.ingestMqttPoint(sub, at, 55)).resolves.toBe("skipped");
    const chain = vault.audit.verify();
    expect(chain.ok).toBe(true);
    if (!chain.ok) return;
    expect(
      chain.entries.filter((e) => e.decision === "allow" && e.token_id === mqttAllowAuditId(sub.id))
        .length,
    ).toBe(1);
    expect(stored()).toBe(1);
  });
});
