/**
 * Fixture-vault MQTT bridge (conformant + mutants). Mirrors product behaviour
 * enough for harness scenario F; not the product module.
 */
import mqtt, { type MqttClient } from "mqtt";
import { normalizeInstant } from "../../../lib/contract.js";
import { appendAudit } from "./audit-log.js";
import { readDomain, writeDomain, type VaultPaths } from "./persist.js";
import {
  isReservedAppleHealthSource,
  normalizeSourceName,
} from "./source.js";
import type { StoredEvent, VaultMutations } from "./types.js";

const MAX_BYTES = 4 * 1024;
const DEFAULT_REJECT_LIMIT = 32;
const DEFAULT_ACCEPT_LIMIT = 256;
const DEFAULT_WINDOW_MS = 60_000;

export type FixtureMqttSubscription = {
  id: string;
  topic: string;
  domain: "health";
  metric: string;
  sensitivity: "public" | "internal" | "secret" | "top_secret";
  source: string;
  max_rejects_per_window?: number;
  max_accepts_per_window?: number;
  window_ms?: number;
};

export type FixtureMqttConfig = {
  broker: { url: string; username: string; password: string; ca?: string };
  subscriptions: FixtureMqttSubscription[];
};

type SubLimiter = {
  windowStart: number;
  rejectAudits: number;
  accepts: number;
  suppressed: number;
  maxRejects: number;
  maxAccepts: number;
  windowMs: number;
};

type StderrGate = {
  note(topic: string, reason: string, subId: string, now: number): void;
  roll(now: number): void;
  flush(): void;
};

function newLimiter(sub: FixtureMqttSubscription, now: number): SubLimiter {
  return {
    windowStart: now,
    rejectAudits: 0,
    accepts: 0,
    suppressed: 0,
    maxRejects: sub.max_rejects_per_window ?? DEFAULT_REJECT_LIMIT,
    maxAccepts: sub.max_accepts_per_window ?? DEFAULT_ACCEPT_LIMIT,
    windowMs: Math.max(1_000, sub.window_ms ?? DEFAULT_WINDOW_MS),
  };
}

function createStderrGate(windowMs: number): StderrGate {
  const ms = Math.max(1_000, windowMs);
  let windowStart = Date.now();
  const loggedReasons = new Set<string>();
  let suppressed = 0;
  let summaryLogged = false;
  const flushSummary = () => {
    if (summaryLogged || suppressed <= 0) return;
    summaryLogged = true;
    process.stderr.write(`mqtt reject summary +${suppressed} supprimés\n`);
  };
  const rollIfNeeded = (now: number) => {
    if (now - windowStart < ms) return;
    flushSummary();
    windowStart = now;
    loggedReasons.clear();
    suppressed = 0;
    summaryLogged = false;
  };
  return {
    note(topic, reason, subId, now) {
      rollIfNeeded(now);
      if (loggedReasons.has(reason)) {
        suppressed += 1;
        return;
      }
      loggedReasons.add(reason);
      const escaped = JSON.stringify(topic)
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
      process.stderr.write(
        `mqtt reject topic=${escaped} reason=${reason} sub=${subId} +${suppressed} supprimés\n`,
      );
    },
    roll(now) {
      rollIfNeeded(now);
    },
    flush() {
      flushSummary();
    },
  };
}

function auditDeny(vp: VaultPaths, tokenId: string): void {
  try {
    appendAudit(vp, "deny", tokenId);
  } catch (err) {
    if (vp.mutations.mqttCrashOnAuditFail) process.exit(1);
    void err;
  }
}

function flushWindow(vp: VaultPaths, subId: string, lim: SubLimiter): void {
  if (lim.suppressed <= 0) return;
  const n = lim.suppressed;
  lim.suppressed = 0;
  auditDeny(vp, `mqtt:rate_limited:sub:${subId}:n=${n}`);
}

function rollWindow(vp: VaultPaths, subId: string, lim: SubLimiter, now: number): void {
  if (now - lim.windowStart < lim.windowMs) return;
  flushWindow(vp, subId, lim);
  lim.windowStart = now;
  lim.rejectAudits = 0;
  lim.accepts = 0;
}

function reject(
  vp: VaultPaths,
  lim: SubLimiter,
  sub: FixtureMqttSubscription,
  reason: string,
  stderr: StderrGate,
): void {
  const now = Date.now();
  rollWindow(vp, sub.id, lim, now);
  stderr.roll(now);
  if (reason === "retained") stderr.note(sub.topic, reason, sub.id, now);
  if (lim.rejectAudits >= lim.maxRejects) {
    lim.suppressed += 1;
    stderr.note(sub.topic, "rate_limited", sub.id, now);
    return;
  }
  lim.rejectAudits += 1;
  auditDeny(vp, `mqtt:reject:${reason}:sub:${sub.id}`);
}

function findPoint(
  events: StoredEvent[],
  source: string,
  metric: string,
  occurred_at: string,
): StoredEvent | undefined {
  for (const e of events) {
    const metrics = e.metrics;
    if (e.source === source && e.occurred_at === occurred_at && metrics !== undefined && metric in metrics) {
      return e;
    }
  }
  return undefined;
}

function storePoint(
  vp: VaultPaths,
  sub: FixtureMqttSubscription,
  occurred_at: string,
  value: number,
  mutations: VaultMutations,
): "imported" | "skipped" | "conflict" {
  const domain = readDomain(vp, sub.domain);
  if (!mutations.mqttAcceptRetain) {
    const known = findPoint(domain.events, sub.source, sub.metric, occurred_at);
    if (known) {
      const metrics = known.metrics ?? {};
      if (metrics[sub.metric] !== value || known.sensitivity !== sub.sensitivity) {
        return "conflict";
      }
      if (mutations.mqttAllowOnSkip) {
        appendAudit(vp, "allow", `mqtt:allow:sub:${sub.id}`);
      }
      return "skipped";
    }
  }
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
  appendAudit(vp, "allow", `mqtt:allow:sub:${sub.id}`);
  return "imported";
}

export type FixtureMqttBridge = { stop: () => Promise<void> };

/**
 * When `mutations.mqttStoreInvalid` is set, invalid payloads are stored as
 * heart_rate=0 and rejects are not audited (targets scenario F1).
 * When `mutations.mqttAcceptRetain` is set, retained packets are stored without
 * dedupe (targets scenario F2).
 */
export function startFixtureMqttBridge(
  vp: VaultPaths,
  config: FixtureMqttConfig,
  mutations: VaultMutations = {},
): FixtureMqttBridge {
  const byTopic = new Map(config.subscriptions.map((s) => [s.topic, s]));
  const limiters = new Map<string, SubLimiter>();
  let stderrWindowMs = DEFAULT_WINDOW_MS;
  for (const sub of config.subscriptions) {
    limiters.set(sub.id, newLimiter(sub, Date.now()));
    const subWindow = Math.max(1_000, sub.window_ms ?? DEFAULT_WINDOW_MS);
    if (subWindow > stderrWindowMs) stderrWindowMs = subWindow;
  }
  const stderr = createStderrGate(stderrWindowMs);
  let stopped = false;
  let client: MqttClient | undefined;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const backoff = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];

  const handle = (topic: string, payload: Buffer, packet: { retain?: boolean }) => {
    if (stopped) return;
    const sub = byTopic.get(topic);
    if (!sub) return;
    const lim = limiters.get(sub.id);
    if (!lim) return;

    if (packet.retain && !mutations.mqttAcceptRetain) {
      reject(vp, lim, sub, "retained", stderr);
      return;
    }
    if (payload.byteLength > MAX_BYTES) {
      if (mutations.mqttStoreInvalid) {
        storePoint(vp, sub, new Date().toISOString(), 0, mutations);
        return;
      }
      reject(vp, lim, sub, "payload_too_large", stderr);
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(payload.toString("utf8"));
    } catch {
      if (mutations.mqttStoreInvalid) {
        storePoint(vp, sub, new Date().toISOString(), 0, mutations);
        return;
      }
      reject(vp, lim, sub, "invalid_json", stderr);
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
        storePoint(vp, sub, new Date().toISOString(), 0, mutations);
        return;
      }
      reject(vp, lim, sub, "invalid_payload", stderr);
      return;
    }
    const occurred_at = normalizeInstant((json as { occurred_at: string }).occurred_at);
    if (occurred_at === undefined) {
      if (mutations.mqttStoreInvalid) {
        storePoint(vp, sub, new Date().toISOString(), 0, mutations);
        return;
      }
      reject(vp, lim, sub, "invalid_payload", stderr);
      return;
    }
    const value = (json as { value: number }).value;
    const now = Date.now();
    rollWindow(vp, sub.id, lim, now);
    stderr.roll(now);
    if (lim.accepts >= lim.maxAccepts) {
      lim.suppressed += 1;
      stderr.note(sub.topic, "rate_limited", sub.id, now);
      return;
    }
    lim.accepts += 1;
    const status = storePoint(vp, sub, occurred_at, value, mutations);
    if (status === "conflict") reject(vp, lim, sub, "conflict", stderr);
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
      const topics = config.subscriptions.map((s) => s.topic);
      next.subscribe(topics, { qos: 0 });
    });
    next.on("message", (topic, payload, packet) => handle(topic, payload, packet));
    next.on("close", () => {
      if (stopped) return;
      const delay = backoff[Math.min(attempt, backoff.length - 1)] ?? 30_000;
      attempt += 1;
      timer = setTimeout(connect, delay);
    });
    next.on("error", () => undefined);
  };

  const windowTimer = setInterval(() => {
    if (stopped) return;
    const now = Date.now();
    for (const [subId, lim] of limiters) {
      rollWindow(vp, subId, lim, now);
    }
    stderr.roll(now);
  }, 1_000);
  windowTimer.unref?.();

  connect();

  return {
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      clearInterval(windowTimer);
      for (const [subId, lim] of limiters) {
        flushWindow(vp, subId, lim);
      }
      stderr.flush();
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
  try {
    const parsed = new URL(json.broker.url);
    if (parsed.username || parsed.password) {
      throw new Error("broker.url must not contain credentials");
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("credentials")) throw err;
    throw new Error("broker.url is not a valid URL");
  }
  for (const sub of json.subscriptions) {
    if (!sub.id) throw new Error("subscription id required");
    if (sub.topic.includes("+") || sub.topic.includes("#")) {
      throw new Error("MQTT topic must be exact (no + or # wildcards)");
    }
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(sub.topic)) {
      throw new Error("MQTT topic must not contain control or format characters");
    }
    if (sub.window_ms !== undefined && sub.window_ms < 1_000) {
      throw new Error("window_ms must be at least 1000");
    }
    const canonical = typeof sub.source === "string" ? normalizeSourceName(sub.source) : undefined;
    if (canonical === undefined) throw new Error("invalid source");
    if (isReservedAppleHealthSource(canonical)) {
      throw new Error('source "apple-health" is reserved');
    }
    sub.source = canonical;
  }
  const host = new URL(json.broker.url).hostname.replace(/^\[|\]$/g, "");
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (!loopback && !json.broker.url.startsWith("mqtts://")) {
    throw new Error("TLS (mqtts://) is required when the broker host is not loopback");
  }
  return json;
}
