import mqtt, { type IClientOptions, type MqttClient } from "mqtt";
import {
  MAX_MQTT_PAYLOAD_BYTES,
  MQTT_DEFAULT_ACCEPT_LIMIT,
  MQTT_DEFAULT_REJECT_LIMIT,
  MQTT_DEFAULT_WINDOW_MS,
  MqttBlockedError,
  MqttConflictError,
  createMqttReceptionClock,
  parseMqttSubscriptionPayload,
  type MqttConfig,
  type MqttMetricSubscription,
  type MqttRejectReason,
  type MqttStateSubscription,
  type MqttSubscription,
  mqttRateLimitedAuditId,
  mqttRejectAuditId,
  assertBrokerTlsPolicy,
} from "../contracts/mqtt.js";
import { readMqttCaFile } from "./mqtt-config-file.js";
import { createMqttStderrGate } from "./mqtt-stderr.js";

export { MqttBlockedError, MqttConflictError };
export { createMqttStderrGate } from "./mqtt-stderr.js";

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

export type MqttIngestStatus = "imported" | "skipped";

export type MqttBridgeHandlers = {
  /**
   * Persist via import_keys + allow-audit in one domain transaction.
   * Throws `MqttConflictError` / `MqttBlockedError` / other errors — never leaves a silent commit.
   */
  ingestPoint: (
    sub: MqttMetricSubscription,
    occurred_at: string,
    value: number,
  ) => Promise<MqttIngestStatus>;
  ingestState: (
    sub: MqttStateSubscription,
    occurred_at: string,
    value: string,
  ) => Promise<MqttIngestStatus>;
  /** Append audit row. Callers must not swallow failures after a successful store. */
  audit: (decision: "allow" | "deny", token_id: string) => void;
};

export type MqttBridge = {
  stop: () => Promise<void>;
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

function newLimiter(sub: MqttSubscription, now: number): SubLimiter {
  return {
    windowStart: now,
    rejectAudits: 0,
    accepts: 0,
    suppressed: 0,
    maxRejects: sub.max_rejects_per_window ?? MQTT_DEFAULT_REJECT_LIMIT,
    maxAccepts: sub.max_accepts_per_window ?? MQTT_DEFAULT_ACCEPT_LIMIT,
    windowMs: sub.window_ms ?? MQTT_DEFAULT_WINDOW_MS,
  };
}

/**
 * Connects as an MQTT client. Broker outages use bounded backoff and never
 * take down `tonacle serve`. Subscribes only to declared exact topics.
 */
export function startMqttBridge(config: MqttConfig, handlers: MqttBridgeHandlers): MqttBridge {
  const tls = assertBrokerTlsPolicy(config.broker.url);
  if (!tls.ok) throw new Error(tls.message);

  const byTopic = new Map<string, MqttSubscription>();
  const clocks = new Map<string, () => string>();
  for (const sub of config.subscriptions) {
    byTopic.set(sub.topic, sub);
    clocks.set(sub.id, createMqttReceptionClock());
  }

  const limiters = new Map<string, SubLimiter>();
  let stderrWindowMs = MQTT_DEFAULT_WINDOW_MS;
  for (const sub of config.subscriptions) {
    limiters.set(sub.id, newLimiter(sub, Date.now()));
    const subWindow = sub.window_ms ?? MQTT_DEFAULT_WINDOW_MS;
    if (subWindow > stderrWindowMs) stderrWindowMs = subWindow;
  }
  const stderrGate = createMqttStderrGate(stderrWindowMs);
  /** CA PEM loaded once at startup (O_NOFOLLOW + S_ISREG + 0600/owner). */
  const caPem =
    config.broker.ca !== undefined ? readMqttCaFile(config.broker.ca) : undefined;

  let stopped = false;
  let client: MqttClient | undefined;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let windowTimer: ReturnType<typeof setInterval> | undefined;
  let connectGeneration = 0;
  /** Serialize import_keys transactions — concurrent IMMEDIATE writers collide. */
  let ingestChain: Promise<void> = Promise.resolve();

  const auditDeny = (token_id: string) => {
    try {
      handlers.audit("deny", token_id);
    } catch {
      // Audit failure must not take down serve; nothing is stored on reject paths.
    }
  };

  const flushWindow = (subId: string, lim: SubLimiter) => {
    if (lim.suppressed <= 0) return;
    const n = lim.suppressed;
    lim.suppressed = 0;
    auditDeny(mqttRateLimitedAuditId(subId, n));
  };

  const rollWindow = (subId: string, lim: SubLimiter, now: number) => {
    if (now - lim.windowStart < lim.windowMs) return;
    flushWindow(subId, lim);
    lim.windowStart = now;
    lim.rejectAudits = 0;
    lim.accepts = 0;
  };

  const reject = (sub: MqttSubscription, reason: MqttRejectReason) => {
    const lim = limiters.get(sub.id);
    if (!lim) return;
    const now = Date.now();
    rollWindow(sub.id, lim, now);
    stderrGate.roll(now);
    if (reason === "retained") stderrGate.note(sub.topic, reason, sub.id, now);
    if (lim.rejectAudits >= lim.maxRejects) {
      lim.suppressed += 1;
      stderrGate.note(sub.topic, "rate_limited", sub.id, now);
      return;
    }
    lim.rejectAudits += 1;
    auditDeny(mqttRejectAuditId(reason, sub.id));
  };

  const tryAcceptQuota = (sub: MqttSubscription): boolean => {
    const lim = limiters.get(sub.id);
    if (!lim) return false;
    const now = Date.now();
    rollWindow(sub.id, lim, now);
    stderrGate.roll(now);
    if (lim.accepts >= lim.maxAccepts) {
      lim.suppressed += 1;
      stderrGate.note(sub.topic, "rate_limited", sub.id, now);
      return false;
    }
    lim.accepts += 1;
    return true;
  };

  const handleMessage = (topic: string, payload: Buffer, packet: { retain?: boolean }) => {
    if (stopped) return;
    const sub = byTopic.get(topic);
    // Undeclared topics are never subscribed; ignore silently if delivered.
    if (!sub) return;

    if (packet.retain) {
      reject(sub, "retained");
      return;
    }
    if (payload.byteLength > MAX_MQTT_PAYLOAD_BYTES) {
      reject(sub, "payload_too_large");
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(payload.toString("utf8"));
    } catch {
      reject(sub, "invalid_json");
      return;
    }
    const parsed = parseMqttSubscriptionPayload(sub, json);
    if (parsed.kind === "invalid") {
      reject(sub, "invalid_payload");
      return;
    }
    if (parsed.kind === "unknown_state") {
      reject(sub, "unknown_state");
      return;
    }
    if (!tryAcceptQuota(sub)) return;

    const clock = clocks.get(sub.id);
    const occurred_at = clock === undefined ? new Date().toISOString() : clock();
    ingestChain = ingestChain
      .then(async () => {
        if (stopped) return;
        try {
          if (sub.kind === "metric" && parsed.kind === "metric") {
            await handlers.ingestPoint(sub, occurred_at, parsed.value);
            return;
          }
          if (sub.kind === "state" && parsed.kind === "state") {
            await handlers.ingestState(sub, occurred_at, parsed.value);
            return;
          }
          reject(sub, "invalid_payload");
        } catch (err: unknown) {
          if (err instanceof MqttBlockedError) {
            reject(sub, "conflict_blocked");
            const now = Date.now();
            stderrGate.roll(now);
            stderrGate.note(sub.topic, "conflict_blocked", sub.id, now);
            return;
          }
          if (err instanceof MqttConflictError) {
            reject(sub, "conflict");
            return;
          }
          reject(sub, "store_failed");
        }
      })
      .catch(() => {
        // Keep the chain alive after a handler fault; reject() already audited.
      });
  };

  const clearReconnect = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    clearReconnect();
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] ?? 30_000;
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  };

  const detach = (c: MqttClient) => {
    c.removeAllListeners();
    c.on("error", () => undefined);
  };

  const connectOptions = (): IClientOptions => {
    const opts: IClientOptions = {
      username: config.broker.username,
      password: config.broker.password,
      reconnectPeriod: 0,
      connectTimeout: 10_000,
      protocolVersion: 4,
    };
    if (caPem !== undefined) {
      opts.ca = caPem;
      opts.rejectUnauthorized = true;
    }
    return opts;
  };

  const connect = () => {
    if (stopped) return;
    const gen = ++connectGeneration;
    clearReconnect();
    if (client) {
      const prev = client;
      client = undefined;
      detach(prev);
      prev.end(true);
    }

    let next: MqttClient;
    try {
      next = mqtt.connect(config.broker.url, connectOptions());
    } catch {
      scheduleReconnect();
      return;
    }
    client = next;

    next.on("connect", () => {
      if (stopped || gen !== connectGeneration) return;
      attempt = 0;
      const topics = config.subscriptions.map((s) => s.topic);
      next.subscribe(topics, { qos: 0 }, (err) => {
        if (err && !stopped) scheduleReconnect();
      });
    });

    next.on("message", (topic, payload, packet) => {
      if (stopped || gen !== connectGeneration) return;
      handleMessage(topic, payload, packet);
    });

    next.on("close", () => {
      if (stopped || gen !== connectGeneration) return;
      scheduleReconnect();
    });

    next.on("error", () => {
      if (stopped || gen !== connectGeneration) return;
      try {
        next.end(true);
      } catch {
        // socket teardown only
      }
    });
  };

  windowTimer = setInterval(() => {
    if (stopped) return;
    const now = Date.now();
    for (const [subId, lim] of limiters) {
      rollWindow(subId, lim, now);
    }
    stderrGate.roll(now);
  }, 1_000);
  // Allow the process to exit without waiting for the window ticker.
  windowTimer.unref?.();

  connect();

  return {
    stop: async () => {
      stopped = true;
      clearReconnect();
      if (windowTimer !== undefined) {
        clearInterval(windowTimer);
        windowTimer = undefined;
      }
      for (const [subId, lim] of limiters) {
        flushWindow(subId, lim);
      }
      stderrGate.flush();
      const c = client;
      client = undefined;
      if (!c) return;
      // Wait for TCP close (not just writable end) so a broker that delays
      // FIN keeps serve mid-stop — F5 flock proof without any env hook.
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 2_000);
        detach(c);
        c.once("close", finish);
        c.end(false, {}, () => undefined);
      });
    },
  };
}
