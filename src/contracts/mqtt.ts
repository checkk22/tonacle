import { z } from "zod";
import {
  RESERVED_APPLE_HEALTH_SOURCE,
  isReservedAppleHealthSource,
  normalizeSourceName,
} from "./apple-health-source.js";
import { METRIC_NAME_RE } from "./metric-name.js";
import { SensitivitySchema } from "./sensitivity.js";
import { normalizeInstant } from "./time.js";

export const MAX_MQTT_PAYLOAD_BYTES = 4 * 1024;

/** Closed reject reasons recorded in audit `token_id` (no payload values, no raw topic). */
export const MQTT_REJECT_REASONS = [
  "retained",
  "payload_too_large",
  "invalid_json",
  "invalid_payload",
  "conflict",
  "store_failed",
] as const;
export type MqttRejectReason = (typeof MQTT_REJECT_REASONS)[number];

export const MQTT_AUDIT_PREFIX = "mqtt:" as const;
export const MQTT_REJECT_AUDIT_PREFIX = "mqtt:reject:" as const;
export const MQTT_ALLOW_AUDIT_PREFIX = "mqtt:allow:" as const;
export const MQTT_RATE_LIMITED_AUDIT_PREFIX = "mqtt:rate_limited:" as const;

/** Subscription id grammar — stable audit reference, never a topic string. */
export const MQTT_SUBSCRIPTION_ID_RE = /^[a-z][a-z0-9_]{0,31}$/;

export function mqttRejectAuditId(reason: MqttRejectReason, subId: string): string {
  return `${MQTT_REJECT_AUDIT_PREFIX}${reason}:sub:${subId}`;
}

export function mqttAllowAuditId(subId: string): string {
  return `${MQTT_ALLOW_AUDIT_PREFIX}sub:${subId}`;
}

export function mqttRateLimitedAuditId(subId: string, count: number): string {
  return `${MQTT_RATE_LIMITED_AUDIT_PREFIX}sub:${subId}:n=${count}`;
}

/** Defaults for per-subscription rolling windows. */
export const MQTT_DEFAULT_REJECT_LIMIT = 32;
export const MQTT_DEFAULT_ACCEPT_LIMIT = 256;
export const MQTT_DEFAULT_WINDOW_MS = 60_000;

const ExactTopicSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((t) => !t.includes("+") && !t.includes("#"), {
    message: "MQTT topic must be exact (no + or # wildcards)",
  })
  .refine((t) => !t.includes("\0"), { message: "MQTT topic must not contain NUL" })
  // Cc/Cf: newlines, ESC, bidi; Zl/Zp (U+2028/U+2029) — JSON.stringify leaves those raw.
  .refine((t) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(t), {
    message: "MQTT topic must not contain control, format, or line/paragraph separators",
  });

const MetricNameSchema = z
  .string()
  .regex(METRIC_NAME_RE, { message: "invalid metric name" });

const SubscriptionIdSchema = z
  .string()
  .regex(MQTT_SUBSCRIPTION_ID_RE, { message: "invalid subscription id" });

const RateBoundSchema = z.number().int().min(1).max(10_000);

/** T2: health only. */
export const MqttSubscriptionSchema = z
  .object({
    id: SubscriptionIdSchema,
    topic: ExactTopicSchema,
    domain: z.literal("health"),
    metric: MetricNameSchema,
    sensitivity: SensitivitySchema,
    source: z
      .string()
      .min(1)
      .max(128)
      .transform((s, ctx) => {
        const canonical = normalizeSourceName(s);
        if (canonical === undefined) {
          ctx.addIssue({ code: "custom", message: "invalid source" });
          return z.NEVER;
        }
        if (isReservedAppleHealthSource(canonical)) {
          ctx.addIssue({
            code: "custom",
            message: `source "${RESERVED_APPLE_HEALTH_SOURCE}" is reserved`,
          });
          return z.NEVER;
        }
        return canonical;
      }),
    max_rejects_per_window: RateBoundSchema.optional(),
    max_accepts_per_window: RateBoundSchema.optional(),
    window_ms: z.number().int().min(1_000).max(3_600_000).optional(),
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
  }, { message: "broker.url must be mqtt:// or mqtts://" })
  .refine((url) => {
    try {
      const parsed = new URL(url);
      return parsed.username === "" && parsed.password === "";
    } catch {
      return false;
    }
  }, { message: "broker.url must not contain credentials" });

export const MqttBrokerSchema = z
  .object({
    url: BrokerUrlSchema,
    username: z.string().min(1),
    password: z.string().min(1),
    /** PEM file path for a private-CA / self-signed LAN broker (mqtts). */
    ca: z.string().min(1).optional(),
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
    const ids = new Set<string>();
    for (const [i, sub] of cfg.subscriptions.entries()) {
      if (topics.has(sub.topic)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate subscription topic: ${sub.topic}`,
          path: ["subscriptions", i, "topic"],
        });
      }
      topics.add(sub.topic);
      if (ids.has(sub.id)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate subscription id: ${sub.id}`,
          path: ["subscriptions", i, "id"],
        });
      }
      ids.add(sub.id);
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
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, message: "broker.url must not contain credentials" };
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

/** Raised when MQTT import_keys sees a conflicting value/sensitivity. */
export class MqttConflictError extends Error {
  readonly code = "conflict" as const;
  constructor() {
    super("mqtt import conflict");
  }
}
