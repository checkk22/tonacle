import { z } from "zod";
import {
  RESERVED_APPLE_HEALTH_SOURCE,
  isReservedAppleHealthSource,
  normalizeSourceName,
} from "./apple-health-source.js";
import { CLOSED_DOMAINS } from "./domain.js";
import { METRIC_NAME_RE } from "./metric-name.js";
import { SensitivitySchema } from "./sensitivity.js";

export const MAX_MQTT_PAYLOAD_BYTES = 4 * 1024;
export const MAX_MQTT_STATE_VALUES = 64;

/** Closed reject reasons recorded in audit `token_id` (no payload values, no raw topic). */
export const MQTT_REJECT_REASONS = [
  "retained",
  "payload_too_large",
  "invalid_json",
  "invalid_payload",
  "unknown_state",
  "conflict",
  "conflict_blocked",
  "store_failed",
] as const;
export type MqttRejectReason = (typeof MQTT_REJECT_REASONS)[number];

export const MQTT_AUDIT_PREFIX = "mqtt:" as const;
export const MQTT_REJECT_AUDIT_PREFIX = "mqtt:reject:" as const;
export const MQTT_ALLOW_AUDIT_PREFIX = "mqtt:allow:" as const;
export const MQTT_RATE_LIMITED_AUDIT_PREFIX = "mqtt:rate_limited:" as const;

/** Subscription id grammar — stable audit reference, never a topic string. */
export const MQTT_SUBSCRIPTION_ID_RE = /^[a-z][a-z0-9_]{0,31}$/;

/** Simple JSON path: dotted identifiers, no expressions. */
export const MQTT_JSON_FIELD_PATH_RE =
  /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/** Names on `Object.prototype` — refused as state values (Map / null-object counts). */
export const OBJECT_PROTOTYPE_NAMES = new Set(Object.getOwnPropertyNames(Object.prototype));

export function isObjectPrototypeName(name: string): boolean {
  return OBJECT_PROTOTYPE_NAMES.has(name);
}

/**
 * Shared MQTT name predicate: `prototype`, plus every own name on `Object.prototype`.
 * Applied to state values and to series / metric names.
 */
export function isForbiddenMqttName(name: string): boolean {
  return name === "prototype" || isObjectPrototypeName(name);
}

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
  .regex(METRIC_NAME_RE, { message: "invalid metric name" })
  .refine((name) => !isForbiddenMqttName(name), {
    message: "name collides with prototype or Object.prototype",
  });

const SubscriptionIdSchema = z
  .string()
  .regex(MQTT_SUBSCRIPTION_ID_RE, { message: "invalid subscription id" });

const RateBoundSchema = z.number().int().min(1).max(10_000);

const FieldPathSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(MQTT_JSON_FIELD_PATH_RE, {
    message: "field must be a simple dotted JSON path",
  })
  .refine(
    (path) =>
      path.split(".").every(
        (part) =>
          part !== "__proto__" && part !== "constructor" && part !== "prototype",
      ),
    { message: "field path must not include Object.prototype names" },
  );

const SourceSchema = z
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
  });

const SubscriptionBase = {
  id: SubscriptionIdSchema,
  topic: ExactTopicSchema,
  domain: z.enum(CLOSED_DOMAINS),
  sensitivity: SensitivitySchema,
  source: SourceSchema,
  field: FieldPathSchema.optional(),
  max_rejects_per_window: RateBoundSchema.optional(),
  max_accepts_per_window: RateBoundSchema.optional(),
  window_ms: z.number().int().min(1_000).max(3_600_000).optional(),
};

export const MqttMetricSubscriptionSchema = z
  .object({
    ...SubscriptionBase,
    kind: z.literal("metric"),
    metric: MetricNameSchema,
  })
  .strict();

export const MqttStateSubscriptionSchema = z
  .object({
    ...SubscriptionBase,
    kind: z.literal("state"),
    state: MetricNameSchema,
    values: z.array(MetricNameSchema).min(1).max(MAX_MQTT_STATE_VALUES),
  })
  .strict()
  .superRefine((sub, ctx) => {
    if (new Set(sub.values).size !== sub.values.length) {
      ctx.addIssue({
        code: "custom",
        message: "state values must be unique",
        path: ["values"],
      });
    }
  });

export const MqttSubscriptionSchema = z.discriminatedUnion("kind", [
  MqttMetricSubscriptionSchema,
  MqttStateSubscriptionSchema,
]);

export type MqttMetricSubscription = z.infer<typeof MqttMetricSubscriptionSchema>;
export type MqttStateSubscription = z.infer<typeof MqttStateSubscriptionSchema>;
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

function seriesName(sub: MqttSubscription): string {
  return sub.kind === "metric" ? sub.metric : sub.state;
}

export const MqttConfigSchema = z
  .object({
    broker: MqttBrokerSchema,
    subscriptions: z.array(MqttSubscriptionSchema).min(1).max(64),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const topics = new Set<string>();
    const ids = new Set<string>();
    const series = new Set<string>();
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
      const key = `${sub.domain}\0${seriesName(sub)}`;
      if (series.has(key)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate series name in domain ${sub.domain}`,
          path: ["subscriptions", i, sub.kind === "metric" ? "metric" : "state"],
        });
      }
      series.add(key);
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

/** Default metric payload when `field` is omitted — no extras, no client timestamp. */
export const MqttMetricPayloadSchema = z
  .object({
    value: z.number().finite(),
  })
  .strict();

/** Default state payload when `field` is omitted — closed name, never free text. */
export const MqttStatePayloadSchema = z
  .object({
    value: z.string().regex(METRIC_NAME_RE, { message: "invalid state value" }),
  })
  .strict();

export type MqttParsedValue =
  | { readonly kind: "metric"; readonly value: number }
  | { readonly kind: "state"; readonly value: string }
  | { readonly kind: "unknown_state" }
  | { readonly kind: "invalid" };

function readJsonPath(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const part of path.split(".")) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) {
      return undefined;
    }
    if (!Object.hasOwn(cur, part)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Parse one MQTT JSON payload for a declared subscription.
 * Unknown state strings are never returned — only the `unknown_state` tag.
 */
export function parseMqttSubscriptionPayload(
  sub: MqttSubscription,
  json: unknown,
): MqttParsedValue {
  if (sub.field === undefined) {
    if (sub.kind === "metric") {
      const parsed = MqttMetricPayloadSchema.safeParse(json);
      return parsed.success
        ? { kind: "metric", value: parsed.data.value }
        : { kind: "invalid" };
    }
    const parsed = MqttStatePayloadSchema.safeParse(json);
    if (!parsed.success) return { kind: "invalid" };
    if (!sub.values.includes(parsed.data.value)) return { kind: "unknown_state" };
    return { kind: "state", value: parsed.data.value };
  }
  const extracted = readJsonPath(json, sub.field);
  if (sub.kind === "metric") {
    if (typeof extracted !== "number" || !Number.isFinite(extracted)) {
      return { kind: "invalid" };
    }
    return { kind: "metric", value: extracted };
  }
  if (typeof extracted !== "string" || !METRIC_NAME_RE.test(extracted)) {
    return { kind: "invalid" };
  }
  if (!sub.values.includes(extracted)) return { kind: "unknown_state" };
  return { kind: "state", value: extracted };
}

/** Reception instant stored as `occurred_at` (canonical UTC, millisecond). */
export function mqttReceptionOccurredAt(now = new Date()): string {
  return now.toISOString();
}

/**
 * Per-series reception clock: `import_keys` uniqueness is millisecond ISO, so a
 * burst in the same millisecond still gets distinct `occurred_at` values.
 */
export function createMqttReceptionClock(): () => string {
  let lastMs = 0;
  return () => {
    let ms = Date.now();
    if (ms <= lastMs) ms = lastMs + 1;
    lastMs = ms;
    return new Date(ms).toISOString();
  };
}

/** Raised when MQTT import_keys sees a conflicting value/sensitivity. */
export class MqttConflictError extends Error {
  readonly code = "conflict" as const;
  constructor() {
    super("mqtt import conflict");
  }
}

/** Raised when `(domain, source)` is in the conflict-budget block. */
export class MqttBlockedError extends Error {
  readonly code = "conflict_blocked" as const;
  constructor() {
    super("mqtt conflict blocked");
  }
}
