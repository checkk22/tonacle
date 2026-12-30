/**
 * Fixture-vault MQTT bridge (conformant + mutants). Mirrors product behaviour
 * enough for harness scenario E; not the product module.
 */
import mqtt, { type MqttClient } from "mqtt";
import { normalizeInstant } from "../../../lib/contract.js";
import { appendAudit } from "./audit-log.js";
import { readDomain, writeDomain, type VaultPaths } from "./persist.js";
import type { StoredEvent, VaultMutations } from "./types.js";

const MAX_BYTES = 4 * 1024;
const REJECT_LIMIT = 32;
const REJECT_WINDOW_MS = 60_000;

export type FixtureMqttSubscription = {
  topic: string;
  domain: "health";
  metric: string;
  sensitivity: "public" | "internal" | "secret" | "top_secret";
  source: string;
};

export type FixtureMqttConfig = {
  broker: { url: string; username: string; password: string };
  subscriptions: FixtureMqttSubscription[];
};

type Limiter = { stamps: number[] };

function allowReject(limiter: Limiter, now = Date.now()): boolean {
  const floor = now - REJECT_WINDOW_MS;
  while (limiter.stamps.length > 0 && (limiter.stamps[0] ?? 0) < floor) {
    limiter.stamps.shift();
  }
  if (limiter.stamps.length >= REJECT_LIMIT) return false;
  limiter.stamps.push(now);
  return true;
}

function reject(
  vp: VaultPaths,
  limiter: Limiter,
  topic: string,
  reason: string,
): void {
  if (!allowReject(limiter)) return;
  appendAudit(vp, "deny", `mqtt:reject:${reason}:${topic}`);
}

function storePoint(
  vp: VaultPaths,
  sub: FixtureMqttSubscription,
  occurred_at: string,
  value: number,
): void {
  const domain = readDomain(vp, sub.domain);
  const event: StoredEvent = {
    id: `mqtt-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    domain: sub.domain,
    source: sub.source,
    sensitivity: sub.sensitivity,
    occurred_at,
    metrics: { [sub.metric]: value },
  };
  domain.events.push(event);
  writeDomain(vp, sub.domain, domain);
}

export type FixtureMqttBridge = { stop: () => Promise<void> };

/**
 * When `mutations.mqttStoreInvalid` is set, invalid payloads are stored as
 * heart_rate=0 and rejects are not audited (targets scenario E).
 */
export function startFixtureMqttBridge(
  vp: VaultPaths,
  config: FixtureMqttConfig,
  mutations: VaultMutations = {},
): FixtureMqttBridge {
  const byTopic = new Map(config.subscriptions.map((s) => [s.topic, s]));
  const limiter: Limiter = { stamps: [] };
  let stopped = false;
  let client: MqttClient | undefined;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const backoff = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];

  const handle = (topic: string, payload: Buffer) => {
    if (stopped) return;
    const sub = byTopic.get(topic);
    if (!sub) {
      if (!mutations.mqttStoreInvalid) reject(vp, limiter, topic, "undeclared_topic");
      return;
    }
    if (payload.byteLength > MAX_BYTES) {
      if (mutations.mqttStoreInvalid) {
        storePoint(vp, sub, new Date().toISOString(), 0);
        return;
      }
      reject(vp, limiter, topic, "payload_too_large");
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(payload.toString("utf8"));
    } catch {
      if (mutations.mqttStoreInvalid) {
        storePoint(vp, sub, new Date().toISOString(), 0);
        return;
      }
      reject(vp, limiter, topic, "invalid_json");
      return;
    }
    if (
      typeof json !== "object" ||
      json === null ||
      typeof (json as { occurred_at?: unknown }).occurred_at !== "string" ||
      typeof (json as { value?: unknown }).value !== "number" ||
      !Number.isFinite((json as { value: number }).value)
    ) {
      if (mutations.mqttStoreInvalid) {
        storePoint(vp, sub, new Date().toISOString(), 0);
        return;
      }
      reject(vp, limiter, topic, "invalid_payload");
      return;
    }
    const occurred_at = normalizeInstant((json as { occurred_at: string }).occurred_at);
    if (occurred_at === undefined) {
      if (mutations.mqttStoreInvalid) {
        storePoint(vp, sub, new Date().toISOString(), 0);
        return;
      }
      reject(vp, limiter, topic, "invalid_payload");
      return;
    }
    const value = (json as { value: number }).value;
    storePoint(vp, sub, occurred_at, value);
    appendAudit(vp, "allow", `mqtt:allow:${topic}`);
  };

  const connect = () => {
    if (stopped) return;
    if (client) {
      client.removeAllListeners();
      client.end(true);
      client = undefined;
    }
    const next = mqtt.connect(config.broker.url, {
      username: config.broker.username,
      password: config.broker.password,
      reconnectPeriod: 0,
      connectTimeout: 10_000,
    });
    client = next;
    next.on("connect", () => {
      attempt = 0;
      next.subscribe("#", { qos: 0 });
    });
    next.on("message", (topic, payload) => handle(topic, payload));
    next.on("close", () => {
      if (stopped) return;
      const delay = backoff[Math.min(attempt, backoff.length - 1)] ?? 30_000;
      attempt += 1;
      timer = setTimeout(connect, delay);
    });
    next.on("error", () => undefined);
  };

  connect();

  return {
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      const c = client;
      client = undefined;
      if (!c) return;
      await new Promise<void>((resolve) => {
        c.end(true, {}, () => resolve());
        setTimeout(resolve, 1_000);
      });
    },
  };
}

export function parseFixtureMqttConfig(raw: string): FixtureMqttConfig {
  const json = JSON.parse(raw) as FixtureMqttConfig;
  if (!json.broker?.url || !Array.isArray(json.subscriptions) || json.subscriptions.length === 0) {
    throw new Error("invalid mqtt config");
  }
  for (const sub of json.subscriptions) {
    if (sub.topic.includes("+") || sub.topic.includes("#")) {
      throw new Error("MQTT topic must be exact (no + or # wildcards)");
    }
  }
  const host = new URL(json.broker.url).hostname.replace(/^\[|\]$/g, "");
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (!loopback && !json.broker.url.startsWith("mqtts://")) {
    throw new Error("TLS (mqtts://) is required when the broker host is not loopback");
  }
  return json;
}
