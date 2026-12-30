import { z } from "zod";
import { METRIC_NAME_RE } from "./metric-name.js";
import { SensitivitySchema } from "./sensitivity.js";
import { normalizeInstant } from "./time.js";

export const MAX_MQTT_PAYLOAD_BYTES = 4 * 1024;

/** Closed reject reasons recorded in audit `token_id` (no payload values). */
export const MQTT_REJECT_REASONS = [
  "undeclared_topic",
  "payload_too_large",
  "invalid_json",
  "invalid_payload",
  "store_failed",
] as const;
export type MqttRejectReason = (typeof MQTT_REJECT_REASONS)[number];

export const MQTT_AUDIT_PREFIX = "mqtt:" as const;
export const MQTT_REJECT_AUDIT_PREFIX = "mqtt:reject:" as const;
export const MQTT_ALLOW_AUDIT_PREFIX = "mqtt:allow:" as const;

/** Audit token_id for a rate-limited reject (topic + coded reason, never the value). */
export function mqttRejectAuditId(reason: MqttRejectReason, topic: string): string {
  return `${MQTT_REJECT_AUDIT_PREFIX}${reason}:${topic}`;
}

export function mqttAllowAuditId(topic: string): string {
  return `${MQTT_ALLOW_AUDIT_PREFIX}${topic}`;
}

/** Reject audits per rolling window — protects audit.db from flood. */
export const MQTT_REJECT_AUDIT_LIMIT = 32;
export const MQTT_REJECT_AUDIT_WINDOW_MS = 60_000;

const ExactTopicSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((t) => !t.includes("+") && !t.includes("#"), {
    message: "MQTT topic must be exact (no + or # wildcards)",
  })
  .refine((t) => !t.includes("\0"), { message: "MQTT topic must not contain NUL" });

const MetricNameSchema = z
  .string()
  .regex(METRIC_NAME_RE, { message: "invalid metric name" });

/** T2: health only. */
export const MqttSubscriptionSchema = z
  .object({
    topic: ExactTopicSchema,
    domain: z.literal("health"),
    metric: MetricNameSchema,
    sensitivity: SensitivitySchema,
    source: z.string().min(1).max(128),
  })
  .strict();

export type MqttSubscription = z.infer<typeof MqttSubscriptionSchema>;

const BrokerUrlSchema = z
  .string()
  .min(1)
  .refine((url) => {
    try {
      const parsed = new URL(url);
      return parsed.protocol === "mqtt:" || parsed.protocol === "mqtts:";
    } catch {
      return false;
    }
  }, { message: "broker.url must be mqtt:// or mqtts://" });

export const MqttBrokerSchema = z
  .object({
    url: BrokerUrlSchema,
    username: z.string().min(1),
    password: z.string().min(1),
  })
  .strict();

export type MqttBroker = z.infer<typeof MqttBrokerSchema>;

export const MqttConfigSchema = z
  .object({
    broker: MqttBrokerSchema,
    subscriptions: z.array(MqttSubscriptionSchema).min(1).max(64),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const topics = new Set<string>();
    for (const [i, sub] of cfg.subscriptions.entries()) {
      if (topics.has(sub.topic)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate subscription topic: ${sub.topic}`,
          path: ["subscriptions", i, "topic"],
        });
      }
      topics.add(sub.topic);
    }
    const tlsOk = assertBrokerTlsPolicy(cfg.broker.url);
    if (!tlsOk.ok) {
      ctx.addIssue({
        code: "custom",
        message: tlsOk.message,
        path: ["broker", "url"],
      });
    }
  });

export type MqttConfig = z.infer<typeof MqttConfigSchema>;

export type BrokerTlsCheck = { ok: true } | { ok: false; message: string };

/** Loopback may use plain mqtt://; any other host requires mqtts://. */
export function assertBrokerTlsPolicy(url: string): BrokerTlsCheck {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, message: "broker.url is not a valid URL" };
  }
  if (parsed.protocol !== "mqtt:" && parsed.protocol !== "mqtts:") {
    return { ok: false, message: "broker.url must be mqtt:// or mqtts://" };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!isLoopbackHost(host) && parsed.protocol !== "mqtts:") {
    return {
      ok: false,
      message: "TLS (mqtts://) is required when the broker host is not loopback",
    };
  }
  return { ok: true };
}

export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "localhost";
}

const OccurredAtSchema = z.string().transform((value, ctx) => {
  const utc = normalizeInstant(value);
  if (utc === undefined) {
    ctx.addIssue({
      code: "custom",
      message: "occurred_at must be ISO-8601 with timezone",
    });
    return z.NEVER;
  }
  return utc;
});

/** Wire payload for one MQTT metric message — no extras. */
export const MqttMessagePayloadSchema = z
  .object({
    occurred_at: OccurredAtSchema,
    value: z.number().finite(),
  })
  .strict();

export type MqttMessagePayload = z.infer<typeof MqttMessagePayloadSchema>;
