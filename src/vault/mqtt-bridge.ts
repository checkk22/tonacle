import mqtt, { type MqttClient } from "mqtt";
import {
  assertBrokerTlsPolicy,
  MAX_MQTT_PAYLOAD_BYTES,
  MQTT_REJECT_AUDIT_LIMIT,
  MQTT_REJECT_AUDIT_WINDOW_MS,
  MqttMessagePayloadSchema,
  type MqttConfig,
  type MqttRejectReason,
  type MqttSubscription,
  mqttAllowAuditId,
  mqttRejectAuditId,
} from "../contracts/mqtt.js";

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

export type MqttBridgeHandlers = {
  /** Same storage path as /ingest after auth (insertRecord + sensitivity floor). */
  storePoint: (sub: MqttSubscription, occurred_at: string, value: number) => Promise<void>;
  /** Append audit row; must not throw into the MQTT event loop. */
  audit: (decision: "allow" | "deny", token_id: string) => void;
};

export type MqttBridge = {
  stop: () => Promise<void>;
};

class RejectAuditLimiter {
  private readonly stamps: number[] = [];

  allow(now = Date.now()): boolean {
    const floor = now - MQTT_REJECT_AUDIT_WINDOW_MS;
    while (this.stamps.length > 0 && (this.stamps[0] ?? 0) < floor) {
      this.stamps.shift();
    }
    if (this.stamps.length >= MQTT_REJECT_AUDIT_LIMIT) return false;
    this.stamps.push(now);
    return true;
  }
}

/**
 * Connects as an MQTT client. Broker outages use bounded backoff and never
 * take down `tonacle serve`. Subscribes to `#` so undeclared topics are audited.
 */
export function startMqttBridge(config: MqttConfig, handlers: MqttBridgeHandlers): MqttBridge {
  const tls = assertBrokerTlsPolicy(config.broker.url);
  if (!tls.ok) throw new Error(tls.message);

  const byTopic = new Map<string, MqttSubscription>();
  for (const sub of config.subscriptions) byTopic.set(sub.topic, sub);

  const limiter = new RejectAuditLimiter();
  let stopped = false;
  let client: MqttClient | undefined;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let connectGeneration = 0;

  const reject = (topic: string, reason: MqttRejectReason) => {
    if (!limiter.allow()) return;
    try {
      handlers.audit("deny", mqttRejectAuditId(reason, topic));
    } catch {
      // Audit failure must not crash the bridge or serve.
    }
  };

  const handleMessage = (topic: string, payload: Buffer) => {
    if (stopped) return;
    const sub = byTopic.get(topic);
    if (!sub) {
      reject(topic, "undeclared_topic");
      return;
    }
    if (payload.byteLength > MAX_MQTT_PAYLOAD_BYTES) {
      reject(topic, "payload_too_large");
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(payload.toString("utf8"));
    } catch {
      reject(topic, "invalid_json");
      return;
    }
    const parsed = MqttMessagePayloadSchema.safeParse(json);
    if (!parsed.success) {
      reject(topic, "invalid_payload");
      return;
    }
    const { occurred_at, value } = parsed.data;
    void handlers
      .storePoint(sub, occurred_at, value)
      .then(() => {
        try {
          handlers.audit("allow", mqttAllowAuditId(topic));
        } catch {
          // ignore
        }
      })
      .catch(() => {
        reject(topic, "store_failed");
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
      next = mqtt.connect(config.broker.url, {
        username: config.broker.username,
        password: config.broker.password,
        reconnectPeriod: 0,
        connectTimeout: 10_000,
        protocolVersion: 4,
      });
    } catch {
      scheduleReconnect();
      return;
    }
    client = next;

    next.on("connect", () => {
      if (stopped || gen !== connectGeneration) return;
      attempt = 0;
      next.subscribe("#", { qos: 0 }, (err) => {
        if (err && !stopped) scheduleReconnect();
      });
    });

    next.on("message", (topic, payload) => {
      if (stopped || gen !== connectGeneration) return;
      handleMessage(topic, payload);
    });

    next.on("close", () => {
      if (stopped || gen !== connectGeneration) return;
      scheduleReconnect();
    });

    next.on("error", () => {
      // Logged nowhere on purpose — serve must stay up; reconnect handles it.
      if (stopped || gen !== connectGeneration) return;
      try {
        next.end(true);
      } catch {
        // ignore
      }
    });
  };

  connect();

  return {
    stop: async () => {
      stopped = true;
      clearReconnect();
      const c = client;
      client = undefined;
      if (!c) return;
      await new Promise<void>((resolve) => {
        detach(c);
        c.end(true, {}, () => resolve());
        setTimeout(resolve, 2_000);
      });
    },
  };
}
