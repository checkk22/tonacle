import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MqttMetricSubscription, MqttStateSubscription } from "../../src/contracts/mqtt.js";
import { MqttBlockedError, mqttRejectAuditId } from "../../src/contracts/mqtt.js";
import { resetIngestConflictLimitsForTests } from "../../src/vault/ingest-conflict-limit.js";
import { startServer } from "../../src/vault/http.js";
import { freshRequestId, openVault, type Vault } from "../../src/vault/vault.js";
import { startMqttBridge } from "../../src/vault/mqtt-bridge.js";
import { Aedes } from "aedes";
import { createServer } from "node:net";
import mqtt from "mqtt";

const MASTER = Buffer.from("unit-test-master");

const metricSub: MqttMetricSubscription = {
  kind: "metric",
  id: "hr",
  topic: "health/heart_rate",
  domain: "health",
  metric: "heart_rate",
  sensitivity: "secret",
  source: "watch",
};

const doorSub: MqttStateSubscription = {
  kind: "state",
  id: "door",
  topic: "home/front_door",
  domain: "home",
  state: "front_door",
  values: ["open", "closed"],
  sensitivity: "internal",
  source: "esp32",
};

let dir: string;
let vault: Vault;

beforeEach(() => {
  resetIngestConflictLimitsForTests();
  dir = mkdtempSync(path.join(tmpdir(), "tonacle-mqtt-state-"));
  vault = openVault(path.join(dir, "vault"), MASTER);
});
afterEach(() => {
  vault.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("MQTT states", () => {
  it("stores closed values and refuses unknown strings without persisting them", async () => {
    await expect(
      vault.ingestMqttState(doorSub, "2024-11-04T08:00:00.000Z", "open"),
    ).resolves.toBe("imported");
    await expect(
      vault.ingestMqttState(doorSub, "2024-11-04T08:00:01.000Z", "ajar"),
    ).rejects.toThrow(/unknown state value/);
    const points = vault.store.listStatePoints(
      vault.store.handle("home"),
      "front_door",
      ["internal", "secret", "top_secret"],
      "1969-12-29T00:00:00.000Z",
    );
    expect(points.map((p) => p.value)).toEqual(["open"]);
  });

  it("publishes closed-week counts only, never timestamps or the current week", async () => {
    for (let i = 0; i < 5; i++) {
      await vault.ingestMqttState(doorSub, `2024-11-0${4 + i}T08:00:00.000Z`, "open");
    }
    for (let i = 0; i < 5; i++) {
      await vault.ingestMqttState(doorSub, `2024-11-0${4 + i}T09:00:00.000Z`, "closed");
    }
    await vault.ingestMqttState(doorSub, new Date().toISOString(), "open");
    const minted = vault.tokens.mintMcp({
      domains: ["home"],
      kinds: ["state"],
      allowed_fields: ["value"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      max_sensitivity: "internal",
      granularity: "week",
      allowed_metrics: ["front_door"],
      not_before: "1969-12-29T00:00:00.000Z",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    const requestId = freshRequestId();
    const verified = await vault.tokens.verifyMcpToken(minted.token, new Date(), requestId);
    expect(verified).toBeTruthy();
    if (!verified) return;
    const result = await vault.aggregate.aggregate({
      requestId,
      verified,
      db: vault.store.handle("home"),
      metric: "front_door",
      min_bucket_size: 5,
    });
    expect(result).toEqual([
      { value: "closed", count: 5, bucket: "2024-W45" },
      { value: "open", count: 5, bucket: "2024-W45" },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/2024-11-/);
  });

  it("omits a week when any value is under the stride (4+1)", async () => {
    for (let i = 0; i < 4; i++) {
      await vault.ingestMqttState(doorSub, `2024-11-0${4 + i}T08:00:00.000Z`, "closed");
    }
    await vault.ingestMqttState(doorSub, "2024-11-08T08:00:00.000Z", "open");
    const minted = vault.tokens.mintMcp({
      domains: ["home"],
      kinds: ["state"],
      allowed_fields: ["value"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      max_sensitivity: "internal",
      granularity: "week",
      allowed_metrics: ["front_door"],
      not_before: "1969-12-29T00:00:00.000Z",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    const requestId = freshRequestId();
    const verified = await vault.tokens.verifyMcpToken(minted.token, new Date(), requestId);
    expect(verified).toBeTruthy();
    if (!verified) return;
    expect(
      await vault.aggregate.aggregate({
        requestId,
        verified,
        db: vault.store.handle("home"),
        metric: "front_door",
        min_bucket_size: 5,
      }),
    ).toBeNull();
  });

  it("omits a week when a rare sensitivity band is present (4 internal + 1 secret)", async () => {
    const secretDoor = { ...doorSub, id: "door-secret", sensitivity: "secret" as const };
    for (let i = 0; i < 4; i++) {
      await vault.ingestMqttState(doorSub, `2024-11-0${4 + i}T08:00:00.000Z`, "open");
    }
    await vault.ingestMqttState(secretDoor, "2024-11-08T08:00:00.000Z", "open");
    for (const max_sensitivity of ["internal", "secret"] as const) {
      const minted = vault.tokens.mintMcp({
        domains: ["home"],
        kinds: ["state"],
        allowed_fields: ["value"],
        mode: "aggregate_only",
        min_bucket_size: 5,
        max_sensitivity,
        granularity: "week",
        allowed_metrics: ["front_door"],
        not_before: "1969-12-29T00:00:00.000Z",
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      });
      const requestId = freshRequestId();
      const verified = await vault.tokens.verifyMcpToken(minted.token, new Date(), requestId);
      expect(verified).toBeTruthy();
      if (!verified) return;
      expect(
        await vault.aggregate.aggregate({
          requestId,
          verified,
          db: vault.store.handle("home"),
          metric: "front_door",
          min_bucket_size: 5,
        }),
      ).toBeNull();
    }
  });

  it("omits a week with 167 closed + 1 open", async () => {
    const base = Date.UTC(2024, 10, 4, 8, 0, 0, 0);
    for (let i = 0; i < 167; i++) {
      await vault.ingestMqttState(doorSub, new Date(base + i).toISOString(), "closed");
    }
    await vault.ingestMqttState(doorSub, new Date(base + 167).toISOString(), "open");
    const minted = vault.tokens.mintMcp({
      domains: ["home"],
      kinds: ["state"],
      allowed_fields: ["value"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      max_sensitivity: "internal",
      granularity: "week",
      allowed_metrics: ["front_door"],
      not_before: "1969-12-29T00:00:00.000Z",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    const requestId = freshRequestId();
    const verified = await vault.tokens.verifyMcpToken(minted.token, new Date(), requestId);
    expect(verified).toBeTruthy();
    if (!verified) return;
    expect(
      await vault.aggregate.aggregate({
        requestId,
        verified,
        db: vault.store.handle("home"),
        metric: "front_door",
        min_bucket_size: 5,
      }),
    ).toBeNull();
  });

  it("omits a closed week under min_bucket_size", async () => {
    for (let i = 0; i < 4; i++) {
      await vault.ingestMqttState(
        doorSub,
        `2024-11-0${4 + i}T08:00:00.000Z`,
        "open",
      );
    }
    const minted = vault.tokens.mintMcp({
      domains: ["home"],
      kinds: ["state"],
      allowed_fields: ["value"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      max_sensitivity: "internal",
      granularity: "week",
      allowed_metrics: ["front_door"],
      not_before: "1969-12-29T00:00:00.000Z",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    const requestId = freshRequestId();
    const verified = await vault.tokens.verifyMcpToken(minted.token, new Date(), requestId);
    expect(verified).toBeTruthy();
    if (!verified) return;
    const result = await vault.aggregate.aggregate({
      requestId,
      verified,
      db: vault.store.handle("home"),
      metric: "front_door",
      min_bucket_size: 5,
    });
    expect(result).toBeNull();
  });

  it("honors not_after on closed-week state counts", async () => {
    const week45 = [
      "2024-11-04T08:00:00.000Z",
      "2024-11-05T08:00:00.000Z",
      "2024-11-06T08:00:00.000Z",
      "2024-11-07T08:00:00.000Z",
      "2024-11-08T08:00:00.000Z",
    ];
    const week46 = [
      "2024-11-11T08:00:00.000Z",
      "2024-11-12T08:00:00.000Z",
      "2024-11-13T08:00:00.000Z",
      "2024-11-14T08:00:00.000Z",
      "2024-11-15T08:00:00.000Z",
    ];
    for (const ts of week45) await vault.ingestMqttState(doorSub, ts, "open");
    for (const ts of week46) await vault.ingestMqttState(doorSub, ts, "closed");
    const minted = vault.tokens.mintMcp({
      domains: ["home"],
      kinds: ["state"],
      allowed_fields: ["value"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      max_sensitivity: "internal",
      granularity: "week",
      allowed_metrics: ["front_door"],
      not_before: "2024-11-04T00:00:00.000Z",
      not_after: "2024-11-11T00:00:00.000Z",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    const requestId = freshRequestId();
    const verified = await vault.tokens.verifyMcpToken(minted.token, new Date(), requestId);
    expect(verified).toBeTruthy();
    if (!verified) return;
    const result = await vault.aggregate.aggregate({
      requestId,
      verified,
      db: vault.store.handle("home"),
      metric: "front_door",
      min_bucket_size: 5,
    });
    expect(result).toEqual([{ value: "open", count: 5, bucket: "2024-W45" }]);
  });
});

describe("429 Retry-After and MQTT block", () => {
  it("returns Retry-After on 429 and audits the first 429 of the window", async () => {
    const minted = vault.tokens.mintIngest("health", "watch");
    const server = await startServer(vault, "127.0.0.1", 0);
    try {
      const post = (occurred_at: string, value: number) =>
        fetch(`${server.baseUrl}/ingest`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${minted.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            domain: "health",
            source: "watch",
            sensitivity: "secret",
            occurred_at,
            metrics: { heart_rate: value },
          }),
        });
      expect((await post("2026-03-01T00:00:00.000Z", 70)).status).toBe(200);
      for (let i = 0; i < 10; i++) {
        expect((await post("2026-03-01T00:00:00.000Z", 80 + i)).status).toBe(409);
      }
      const blocked = await post("2026-03-01T00:00:00.000Z", 99);
      expect(blocked.status).toBe(429);
      const retry = blocked.headers.get("retry-after");
      expect(retry).toMatch(/^[1-9][0-9]*$/);
      const again = await post("2026-03-01T00:00:09.000Z", 1);
      expect(again.status).toBe(429);
      const chain = vault.audit.verify();
      expect(chain.ok).toBe(true);
      if (!chain.ok) return;
      expect(
        chain.entries.filter((e) =>
          e.token_id.startsWith("ingest:conflict_rate_limited:health:watch:"),
        ).length,
      ).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("MQTT does not bypass a (domain, source) 429 block", async () => {
    const minted = vault.tokens.mintIngest("health", metricSub.source);
    expect(
      await vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: metricSub.source,
          sensitivity: "secret",
          occurred_at: "2026-03-01T00:00:00.000Z",
          metrics: { heart_rate: 70 },
        }),
      ),
    ).toEqual({ ok: true });
    for (let i = 0; i < 11; i++) {
      await vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: metricSub.source,
          sensitivity: "secret",
          occurred_at: "2026-03-01T00:00:00.000Z",
          metrics: { heart_rate: 80 + i },
        }),
      );
    }
    await expect(
      vault.ingestMqttPoint(metricSub, "2026-03-02T00:00:00.000Z", 60),
    ).rejects.toBeInstanceOf(MqttBlockedError);
    expect(
      vault.store.metricStats(
        vault.store.handle("health"),
        "heart_rate",
        ["secret"],
        "1969-12-29T00:00:00.000Z",
      ).count,
    ).toBe(1);
  });
});

describe("MQTT reception clock", () => {
  it("stores a same-millisecond burst as distinct import_keys", async () => {
    const broker = new Aedes();
    await broker.listen();
    const server = createServer(broker.handle);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("bind failed");
    const url = `mqtt://127.0.0.1:${addr.port}`;
    const stamps: string[] = [];
    const bridge = startMqttBridge(
      {
        broker: { url, username: "u", password: "p" },
        subscriptions: [metricSub],
      },
      {
        ingestPoint: async (_sub, at, value) =>
          vault.ingestMqttPoint(metricSub, at, value).then((status) => {
            stamps.push(at);
            return status;
          }),
        ingestState: async () => "imported",
        audit: (decision, token_id) => {
          vault.audit.appendNow({
            decision,
            token_id,
            ts: new Date().toISOString(),
          });
        },
      },
    );
    try {
      await new Promise((r) => setTimeout(r, 400));
      const pub = mqtt.connect(url, {
        username: "u",
        password: "p",
        reconnectPeriod: 0,
      });
      await new Promise<void>((resolve, reject) => {
        pub.once("connect", () => resolve());
        pub.once("error", reject);
      });
      for (const value of [60, 70, 80, 90, 100]) {
        await new Promise<void>((resolve, reject) => {
          pub.publish(metricSub.topic, JSON.stringify({ value }), { qos: 0 }, (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      }
      await new Promise((r) => setTimeout(r, 400));
      pub.end(true);
      expect(stamps).toHaveLength(5);
      expect(new Set(stamps).size).toBe(5);
      expect(
        vault.store.metricStats(
          vault.store.handle("health"),
          "heart_rate",
          ["secret"],
          "1969-12-29T00:00:00.000Z",
        ).count,
      ).toBe(5);
    } finally {
      await bridge.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await new Promise<void>((resolve) => {
        broker.close(() => resolve());
      });
    }
  });
});

describe("MQTT client is subscribe-only", () => {
  it("never publishes to the broker", async () => {
    const broker = new Aedes();
    await broker.listen();
    const publisherIds = new Set<string>();
    const subscriberIds = new Set<string>();
    broker.on("subscribe", (_subs, client) => {
      if (client?.id) subscriberIds.add(client.id);
    });
    broker.on("publish", (_packet, client) => {
      if (client?.id) publisherIds.add(client.id);
    });
    const server = createServer(broker.handle);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("bind failed");
    const url = `mqtt://127.0.0.1:${addr.port}`;
    const stored: number[] = [];
    const bridge = startMqttBridge(
      {
        broker: { url, username: "u", password: "p" },
        subscriptions: [metricSub],
      },
      {
        ingestPoint: async (_sub, _at, value) => {
          stored.push(value);
          return "imported";
        },
        ingestState: async () => "imported",
        audit: () => undefined,
      },
    );
    try {
      await new Promise((r) => setTimeout(r, 400));
      const pub = mqtt.connect(url, {
        username: "u",
        password: "p",
        reconnectPeriod: 0,
      });
      await new Promise<void>((resolve, reject) => {
        pub.once("connect", () => resolve());
        pub.once("error", reject);
      });
      await new Promise<void>((resolve, reject) => {
        pub.publish(metricSub.topic, JSON.stringify({ value: 71 }), { qos: 0 }, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      await new Promise((r) => setTimeout(r, 400));
      pub.end(true);
      expect(stored).toEqual([71]);
      expect(subscriberIds.size).toBeGreaterThan(0);
      expect(publisherIds.size).toBeGreaterThan(0);
      const overlap = [...publisherIds].filter((id) => subscriberIds.has(id));
      expect(overlap).toEqual([]);
      expect(mqttRejectAuditId("unknown_state", "door")).toBe(
        "mqtt:reject:unknown_state:sub:door",
      );
    } finally {
      await bridge.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await new Promise<void>((resolve) => {
        broker.close(() => resolve());
      });
    }
  });
});
