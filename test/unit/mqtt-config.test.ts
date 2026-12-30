import { describe, expect, it } from "vitest";
import {
  assertBrokerTlsPolicy,
  isLoopbackHost,
  MqttConfigSchema,
  MqttMessagePayloadSchema,
  mqttAllowAuditId,
  mqttRejectAuditId,
} from "../../src/contracts/mqtt.js";

describe("MqttConfigSchema", () => {
  const baseSub = {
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

  it("rejects non-health domain", () => {
    const parsed = MqttConfigSchema.safeParse({
      broker: {
        url: "mqtt://127.0.0.1:1883",
        username: "u",
        password: "p",
      },
      subscriptions: [{ ...baseSub, domain: "finance" }],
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

  it("refuses plain mqtt to remote host", () => {
    expect(assertBrokerTlsPolicy("mqtt://10.0.0.1:1883").ok).toBe(false);
    expect(assertBrokerTlsPolicy("mqtts://10.0.0.1:8883").ok).toBe(true);
    expect(assertBrokerTlsPolicy("mqtt://127.0.0.1:1883").ok).toBe(true);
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
  it("encode reason and topic without the value", () => {
    expect(mqttRejectAuditId("invalid_json", "a/b")).toBe("mqtt:reject:invalid_json:a/b");
    expect(mqttAllowAuditId("a/b")).toBe("mqtt:allow:a/b");
  });
});
