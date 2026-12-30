import { chmodSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { auditChainPayload } from "../../src/contracts/audit.js";
import {
  assertBrokerTlsPolicy,
  isLoopbackHost,
  MqttConfigSchema,
  MqttMessagePayloadSchema,
  mqttAllowAuditId,
  mqttRateLimitedAuditId,
  mqttRejectAuditId,
} from "../../src/contracts/mqtt.js";

describe("MqttConfigSchema", () => {
  const baseSub = {
    id: "hr",
    topic: "health/heart_rate",
    domain: "health" as const,
    metric: "heart_rate",
    sensitivity: "secret" as const,
    source: "watch",
  };

  it("accepts loopback mqtt:// without TLS", () => {
    const parsed = MqttConfigSchema.safeParse({
      broker: {
        url: "mqtt://127.0.0.1:1883",
        username: "u",
        password: "p",
      },
      subscriptions: [baseSub],
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects credentials embedded in broker.url", () => {
    const parsed = MqttConfigSchema.safeParse({
      broker: {
        url: "mqtt://user:pass@127.0.0.1:1883",
        username: "u",
        password: "p",
      },
      subscriptions: [baseSub],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects reserved source apple-health", () => {
    const parsed = MqttConfigSchema.safeParse({
      broker: {
        url: "mqtt://127.0.0.1:1883",
        username: "u",
        password: "p",
      },
      subscriptions: [{ ...baseSub, source: "apple-health" }],
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts optional ca path for mqtts", () => {
    const parsed = MqttConfigSchema.safeParse({
      broker: {
        url: "mqtts://broker.example.com:8883",
        username: "u",
        password: "p",
        ca: "/etc/tonacle/broker-ca.pem",
      },
      subscriptions: [baseSub],
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects wildcard + in subscription topic", () => {
    const parsed = MqttConfigSchema.safeParse({
      broker: {
        url: "mqtt://127.0.0.1:1883",
        username: "u",
        password: "p",
      },
      subscriptions: [{ ...baseSub, topic: "health/+" }],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects wildcard # in subscription topic", () => {
    const parsed = MqttConfigSchema.safeParse({
      broker: {
        url: "mqtt://127.0.0.1:1883",
        username: "u",
        password: "p",
      },
      subscriptions: [{ ...baseSub, topic: "health/#" }],
    });
    expect(parsed.success).toBe(false);
  });

  it("requires TLS (mqtts://) when broker host is not loopback", () => {
    const plain = MqttConfigSchema.safeParse({
      broker: {
        url: "mqtt://broker.example.com:1883",
        username: "u",
        password: "p",
      },
      subscriptions: [baseSub],
    });
    expect(plain.success).toBe(false);

    const tls = MqttConfigSchema.safeParse({
      broker: {
        url: "mqtts://broker.example.com:8883",
        username: "u",
        password: "p",
      },
      subscriptions: [baseSub],
    });
    expect(tls.success).toBe(true);
  });

  it("rejects unknown subscription keys (.strict)", () => {
    const parsed = MqttConfigSchema.safeParse({
      broker: {
        url: "mqtt://127.0.0.1:1883",
        username: "u",
        password: "p",
      },
      subscriptions: [{ ...baseSub, qos: 1 }],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects non-health domain and missing id", () => {
    expect(
      MqttConfigSchema.safeParse({
        broker: {
          url: "mqtt://127.0.0.1:1883",
          username: "u",
          password: "p",
        },
        subscriptions: [{ ...baseSub, domain: "finance" }],
      }).success,
    ).toBe(false);
    expect(
      MqttConfigSchema.safeParse({
        broker: {
          url: "mqtt://127.0.0.1:1883",
          username: "u",
          password: "p",
        },
        subscriptions: [
          {
            topic: baseSub.topic,
            domain: baseSub.domain,
            metric: baseSub.metric,
            sensitivity: baseSub.sensitivity,
            source: baseSub.source,
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate subscription ids", () => {
    const parsed = MqttConfigSchema.safeParse({
      broker: {
        url: "mqtt://127.0.0.1:1883",
        username: "u",
        password: "p",
      },
      subscriptions: [baseSub, { ...baseSub, topic: "health/other" }],
    });
    expect(parsed.success).toBe(false);
  });
});

describe("assertBrokerTlsPolicy / isLoopbackHost", () => {
  it("classifies loopback hosts", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("broker.example.com")).toBe(false);
  });

  it("refuses plain mqtt to remote host and credentials in url", () => {
    expect(assertBrokerTlsPolicy("mqtt://10.0.0.1:1883").ok).toBe(false);
    expect(assertBrokerTlsPolicy("mqtts://10.0.0.1:8883").ok).toBe(true);
    expect(assertBrokerTlsPolicy("mqtt://127.0.0.1:1883").ok).toBe(true);
    expect(assertBrokerTlsPolicy("mqtt://u:p@127.0.0.1:1883").ok).toBe(false);
  });
});

describe("MqttMessagePayloadSchema", () => {
  it("canonicalizes occurred_at to UTC and rejects non-finite value", () => {
    const ok = MqttMessagePayloadSchema.safeParse({
      occurred_at: "2026-01-01T01:00:00+01:00",
      value: 72.5,
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.occurred_at).toBe("2026-01-01T00:00:00.000Z");
    }
    expect(
      MqttMessagePayloadSchema.safeParse({
        occurred_at: "2026-01-01T00:00:00Z",
        value: Number.POSITIVE_INFINITY,
      }).success,
    ).toBe(false);
    expect(
      MqttMessagePayloadSchema.safeParse({
        occurred_at: "2026-01-01T00:00:00Z",
        value: 1,
        extra: true,
      }).success,
    ).toBe(false);
  });
});

describe("mqtt audit ids", () => {
  it("reference subscription id, never the raw topic", () => {
    expect(mqttRejectAuditId("invalid_json", "hr")).toBe("mqtt:reject:invalid_json:sub:hr");
    expect(mqttAllowAuditId("hr")).toBe("mqtt:allow:sub:hr");
    expect(mqttRateLimitedAuditId("hr", 7)).toBe("mqtt:rate_limited:sub:hr:n=7");
  });
});

describe("auditChainPayload canonicalization", () => {
  it("distinguishes pipe-ambiguous token_id / ts collisions", () => {
    const a = auditChainPayload({
      id: 1,
      decision: "allow",
      token_id: "evil|2026-01-01T00:00:00.000Z|fake",
      ts: "t",
      prev_hmac: "p",
    });
    const b = auditChainPayload({
      id: 1,
      decision: "allow",
      token_id: "evil",
      ts: "2026-01-01T00:00:00.000Z|fake|t",
      prev_hmac: "p",
    });
    // Old pipe-concat form collided as: 1|allow|evil|2026-01-01T00:00:00.000Z|fake|t|p
    expect(a).not.toBe(b);
    expect(a.includes(`:${"evil|2026-01-01T00:00:00.000Z|fake"}|`)).toBe(true);
    expect(b.includes(`:${"evil"}|`)).toBe(true);
  });
});

describe("mqtt-config file mode", () => {
  it("group/other bits are detectable for the cli gate", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tonacle-mqtt-mode-"));
    const file = path.join(dir, "mqtt.json");
    writeFileSync(file, "{}", { mode: 0o600 });
    chmodSync(file, 0o644);
    expect((statSync(file).mode & 0o077) !== 0).toBe(true);
  });
});
