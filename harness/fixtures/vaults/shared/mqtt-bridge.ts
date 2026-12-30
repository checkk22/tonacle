/**
 * Fixture-vault MQTT bridge (conformant + mutants). Mirrors product behaviour
 * enough for harness scenario F; not the product module.
 */
import mqtt, { type MqttClient } from "mqtt";
import { appendAudit, FixtureAuditStateDesyncError } from "./audit-log.js";
import {
  fixtureSourceBlocked,
  noteFixtureMqttConflict,
} from "./ops.js";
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
const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/;
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

export type FixtureMqttMetricSub = {
  kind: "metric";
  id: string;
  topic: string;
  domain: "health" | "finance" | "home" | "docs";
  metric: string;
  sensitivity: "public" | "internal" | "secret" | "top_secret";
  source: string;
  field?: string;
  max_rejects_per_window?: number;
  max_accepts_per_window?: number;
  window_ms?: number;
};

export type FixtureMqttStateSub = {
  kind: "state";
  id: string;
  topic: string;
  domain: "health" | "finance" | "home" | "docs";
  state: string;
  values: string[];
  sensitivity: "public" | "internal" | "secret" | "top_secret";
  source: string;
  field?: string;
  max_rejects_per_window?: number;
  max_accepts_per_window?: number;
  window_ms?: number;
};

export type FixtureMqttSubscription = FixtureMqttMetricSub | FixtureMqttStateSub;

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

function auditDeny(
  vp: VaultPaths,
  tokenId: string,
  onAuditDesync?: () => void,
): void {
  try {
    appendAudit(vp, "deny", tokenId);
  } catch (err) {
    if (err instanceof FixtureAuditStateDesyncError) {
      process.stderr.write(`${err.message}\n`);
      onAuditDesync?.();
      throw err;
    }
    if (vp.mutations.mqttCrashOnAuditFail) process.exit(1);
    void err;
  }
}

function flushWindow(
  vp: VaultPaths,
  subId: string,
  lim: SubLimiter,
  onAuditDesync?: () => void,
): void {
  if (lim.suppressed <= 0) return;
  const n = lim.suppressed;
  lim.suppressed = 0;
  auditDeny(vp, `mqtt:rate_limited:sub:${subId}:n=${n}`, onAuditDesync);
}

function rollWindow(
  vp: VaultPaths,
  subId: string,
  lim: SubLimiter,
  now: number,
  onAuditDesync?: () => void,
): void {
  if (now - lim.windowStart < lim.windowMs) return;
  flushWindow(vp, subId, lim, onAuditDesync);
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
  onAuditDesync?: () => void,
): void {
  const now = Date.now();
  rollWindow(vp, sub.id, lim, now, onAuditDesync);
  stderr.roll(now);
  if (reason === "retained" || reason === "conflict_blocked") {
    stderr.note(sub.topic, reason, sub.id, now);
  }
  if (lim.rejectAudits >= lim.maxRejects) {
    lim.suppressed += 1;
    stderr.note(sub.topic, "rate_limited", sub.id, now);
    return;
  }
  lim.rejectAudits += 1;
  auditDeny(vp, `mqtt:reject:${reason}:sub:${sub.id}`, onAuditDesync);
}

function readPath(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const part of path.split(".")) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function findMetric(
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

function findState(
  events: StoredEvent[],
  source: string,
  state: string,
  occurred_at: string,
): StoredEvent | undefined {
  for (const e of events) {
    const states = e.states;
    if (e.source === source && e.occurred_at === occurred_at && states !== undefined && state in states) {
      return e;
    }
  }
  return undefined;
}

function storeMetric(
  vp: VaultPaths,
  sub: FixtureMqttMetricSub,
  occurred_at: string,
  value: number,
  mutations: VaultMutations,
): "imported" | "skipped" | "conflict" {
  const domain = readDomain(vp, sub.domain);
  if (!mutations.mqttAcceptRetain) {
    const known = findMetric(domain.events, sub.source, sub.metric, occurred_at);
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

function storeState(
  vp: VaultPaths,
  sub: FixtureMqttStateSub,
  occurred_at: string,
  value: string,
  mutations: VaultMutations,
): "imported" | "skipped" | "conflict" {
  const domain = readDomain(vp, sub.domain);
  if (!mutations.mqttAcceptRetain) {
    const known = findState(domain.events, sub.source, sub.state, occurred_at);
    if (known) {
      const states = known.states ?? {};
      if (states[sub.state] !== value || known.sensitivity !== sub.sensitivity) {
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
    states: { [sub.state]: value },
  };
  domain.events.push(event);
  writeDomain(vp, sub.domain, domain);
  appendAudit(vp, "allow", `mqtt:allow:sub:${sub.id}`);
  return "imported";
}

export type FixtureMqttBridge = { stop: () => Promise<void> };

export function startFixtureMqttBridge(
  vp: VaultPaths,
  config: FixtureMqttConfig,
  mutations: VaultMutations = {},
  opts: { onAuditDesync?: () => void } = {},
): FixtureMqttBridge {
  const byTopic = new Map(config.subscriptions.map((s) => [s.topic, s]));
  const lastReceptionMs = new Map<string, number>();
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
  const onDesync = opts.onAuditDesync;

  const handle = (topic: string, payload: Buffer, packet: { retain?: boolean }) => {
    if (stopped) return;
    const sub = byTopic.get(topic);
    if (!sub) return;
    const lim = limiters.get(sub.id);
    if (!lim) return;

    try {
      if (packet.retain && !mutations.mqttAcceptRetain) {
        reject(vp, lim, sub, "retained", stderr, onDesync);
        return;
      }
      if (payload.byteLength > MAX_BYTES) {
        if (mutations.mqttStoreInvalid && sub.kind === "metric") {
          storeMetric(vp, sub, new Date().toISOString(), 0, mutations);
          return;
        }
        reject(vp, lim, sub, "payload_too_large", stderr, onDesync);
        return;
      }
      let json: unknown;
      try {
        json = JSON.parse(payload.toString("utf8"));
      } catch {
        if (mutations.mqttStoreInvalid && sub.kind === "metric") {
          storeMetric(vp, sub, new Date().toISOString(), 0, mutations);
          return;
        }
        reject(vp, lim, sub, "invalid_json", stderr, onDesync);
        return;
      }

      let metricValue: number | undefined;
      let stateValue: string | undefined;
      if (sub.kind === "metric") {
        if (sub.field !== undefined) {
          const extracted = readPath(json, sub.field);
          if (typeof extracted === "number" && Number.isFinite(extracted)) metricValue = extracted;
        } else if (
          typeof json === "object" &&
          json !== null &&
          !Array.isArray(json) &&
          Object.keys(json).length === 1 &&
          typeof (json as { value?: unknown }).value === "number" &&
          Number.isFinite((json as { value: number }).value)
        ) {
          metricValue = (json as { value: number }).value;
        }
        if (metricValue === undefined) {
          if (mutations.mqttStoreInvalid) {
            storeMetric(vp, sub, new Date().toISOString(), 0, mutations);
            return;
          }
          reject(vp, lim, sub, "invalid_payload", stderr, onDesync);
          return;
        }
      } else {
        if (sub.field !== undefined) {
          const extracted = readPath(json, sub.field);
          if (typeof extracted === "string") stateValue = extracted;
        } else if (
          typeof json === "object" &&
          json !== null &&
          !Array.isArray(json) &&
          Object.keys(json).length === 1 &&
          typeof (json as { value?: unknown }).value === "string"
        ) {
          stateValue = (json as { value: string }).value;
        }
        if (stateValue === undefined || !NAME_RE.test(stateValue)) {
          reject(vp, lim, sub, "invalid_payload", stderr, onDesync);
          return;
        }
        if (!sub.values.includes(stateValue) && !mutations.mqttStoreUnknownState) {
          reject(vp, lim, sub, "unknown_state", stderr, onDesync);
          return;
        }
      }

      const now = Date.now();
      rollWindow(vp, sub.id, lim, now, onDesync);
      stderr.roll(now);
      if (lim.accepts >= lim.maxAccepts) {
        lim.suppressed += 1;
        stderr.note(sub.topic, "rate_limited", sub.id, now);
        return;
      }
      lim.accepts += 1;
      if (!mutations.mqttIgnoreConflictBlock && fixtureSourceBlocked(vp, sub.domain, sub.source)) {
        reject(vp, lim, sub, "conflict_blocked", stderr, onDesync);
        return;
      }
      let ms = Date.now();
      const prev = lastReceptionMs.get(sub.id) ?? 0;
      if (ms <= prev) ms = prev + 1;
      lastReceptionMs.set(sub.id, ms);
      const occurred_at = new Date(ms).toISOString();
      const status =
        sub.kind === "metric" && metricValue !== undefined
          ? storeMetric(vp, sub, occurred_at, metricValue, mutations)
          : sub.kind === "state" && stateValue !== undefined
            ? storeState(vp, sub, occurred_at, stateValue, mutations)
            : "conflict";
      if (status === "conflict") {
        noteFixtureMqttConflict(vp, sub.domain, sub.source);
        reject(vp, lim, sub, "conflict", stderr, onDesync);
      }
    } catch (err) {
      if (err instanceof FixtureAuditStateDesyncError) {
        process.stderr.write(`${err.message}\n`);
        onDesync?.();
        return;
      }
      throw err;
    }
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
      rollWindow(vp, subId, lim, now, onDesync);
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
        flushWindow(vp, subId, lim, onDesync);
      }
      stderr.flush();
      const c = client;
      client = undefined;
      if (!c) return;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 2_000);
        c.removeAllListeners();
        c.on("error", () => undefined);
        c.once("close", finish);
        c.end(false, {}, () => undefined);
      });
    },
  };
}

const OBJECT_PROTOTYPE_NAMES = new Set(Object.getOwnPropertyNames(Object.prototype));

function isForbiddenMqttName(name: string): boolean {
  return name === "prototype" || OBJECT_PROTOTYPE_NAMES.has(name);
}

export function parseFixtureMqttConfig(
  raw: string,
  mutations: VaultMutations = {},
): FixtureMqttConfig {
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
    if (sub.kind !== "metric" && sub.kind !== "state") {
      throw new Error("subscription kind required");
    }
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
    if (sub.field !== undefined) {
      if (!FIELD_RE.test(sub.field)) {
        throw new Error("field must be a simple dotted JSON path");
      }
      for (const part of sub.field.split(".")) {
        if (part === "__proto__" || part === "constructor" || part === "prototype") {
          throw new Error("field path must not include Object.prototype names");
        }
      }
    }
    if (!mutations.mqttAllowForbiddenMqttNames) {
      if (sub.kind === "metric" && isForbiddenMqttName(sub.metric)) {
        throw new Error("name collides with prototype or Object.prototype");
      }
      if (sub.kind === "state" && isForbiddenMqttName(sub.state)) {
        throw new Error("name collides with prototype or Object.prototype");
      }
    }
    if (sub.kind === "state") {
      if (!Array.isArray(sub.values) || sub.values.length === 0 || sub.values.length > 64) {
        throw new Error("state values required");
      }
      if (!mutations.mqttAllowObjectPrototypeState && !mutations.mqttAllowForbiddenMqttNames) {
        for (const value of sub.values) {
          if (isForbiddenMqttName(value)) {
            throw new Error("state value collides with Object.prototype");
          }
        }
      }
    }
  }
  const host = new URL(json.broker.url).hostname.replace(/^\[|\]$/g, "");
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (!loopback && !json.broker.url.startsWith("mqtts://")) {
    throw new Error("TLS (mqtts://) is required when the broker host is not loopback");
  }
  return json;
}
