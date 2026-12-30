import {
  chmodSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  readMqttCaFile,
  readMqttConfigFile,
} from "../../src/vault/mqtt-config-file.js";
import {
  createMqttStderrGate,
  escapeMqttTopicForStderr,
} from "../../src/vault/mqtt-stderr.js";
import {
  noteConflictBlockStderr,
  resetConflictBlockStderrForTests,
} from "../../src/vault/ingest-conflict-limit.js";
import { auditChainPayload } from "../../src/contracts/audit.js";
import {
  assertBrokerTlsPolicy,
  isLoopbackHost,
  MqttConfigSchema,
  MqttMetricPayloadSchema,
  parseMqttSubscriptionPayload,
  createMqttReceptionClock,
  mqttAllowAuditId,
  mqttRateLimitedAuditId,
  mqttRejectAuditId,
} from "../../src/contracts/mqtt.js";

describe("MqttConfigSchema", () => {
  const baseSub = {
    kind: "metric" as const,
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
    for (const source of ["apple_health", "apple.health", "applehealth", "Apple_Health"]) {
      expect(
        MqttConfigSchema.safeParse({
          broker: {
            url: "mqtt://127.0.0.1:1883",
            username: "u",
            password: "p",
          },
          subscriptions: [{ ...baseSub, source }],
        }).success,
      ).toBe(false);
    }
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

  it("rejects Cc/Cf/Zl/Zp in subscription topic (newline, ESC, bidi, LS/PS)", () => {
    const broker = {
      url: "mqtt://127.0.0.1:1883",
      username: "u",
      password: "p",
    };
    for (const topic of [
      "t/a\nFAKE",
      "t/a\u001bFAKE",
      "t/\u202Eevil",
      "rt/\u2028ls",
      "rt/\u2029ps",
    ]) {
      const parsed = MqttConfigSchema.safeParse({
        broker,
        subscriptions: [{ ...baseSub, topic }],
      });
      expect(parsed.success, topic).toBe(false);
    }
  });

  it("rejects window_ms below 1000", () => {
    const parsed = MqttConfigSchema.safeParse({
      broker: {
        url: "mqtt://127.0.0.1:1883",
        username: "u",
        password: "p",
      },
      subscriptions: [{ ...baseSub, window_ms: 999 }],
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

  it("accepts any closed domain and rejects missing kind or id", () => {
    expect(
      MqttConfigSchema.safeParse({
        broker: {
          url: "mqtt://127.0.0.1:1883",
          username: "u",
          password: "p",
        },
        subscriptions: [{ ...baseSub, domain: "finance" }],
      }).success,
    ).toBe(true);
    expect(
      MqttConfigSchema.safeParse({
        broker: {
          url: "mqtt://127.0.0.1:1883",
          username: "u",
          password: "p",
        },
        subscriptions: [{ ...baseSub, kind: undefined }],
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
            kind: "metric",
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

describe("MqttMetricPayloadSchema", () => {
  it("accepts a finite value and rejects extras, timestamps, and non-finite", () => {
    expect(MqttMetricPayloadSchema.safeParse({ value: 72.5 }).success).toBe(true);
    expect(
      MqttMetricPayloadSchema.safeParse({
        value: Number.POSITIVE_INFINITY,
      }).success,
    ).toBe(false);
    expect(
      MqttMetricPayloadSchema.safeParse({
        occurred_at: "2026-01-01T00:00:00Z",
        value: 1,
      }).success,
    ).toBe(false);
    expect(
      MqttMetricPayloadSchema.safeParse({
        value: 1,
        extra: true,
      }).success,
    ).toBe(false);
  });

  it("extracts a simple JSON field path and tags unknown states without the raw string", () => {
    const metric = parseMqttSubscriptionPayload(
      {
        kind: "metric",
        id: "hr",
        topic: "health/heart_rate",
        domain: "health",
        metric: "heart_rate",
        sensitivity: "secret",
        source: "watch",
        field: "sensors.hr",
      },
      { sensors: { hr: 81 } },
    );
    expect(metric).toEqual({ kind: "metric", value: 81 });
    const stateSub = {
      kind: "state" as const,
      id: "door",
      topic: "home/door",
      domain: "home" as const,
      state: "front_door",
      values: ["open", "closed"],
      sensitivity: "internal" as const,
      source: "esp32",
    };
    expect(parseMqttSubscriptionPayload(stateSub, { value: "open" })).toEqual({
      kind: "state",
      value: "open",
    });
    expect(parseMqttSubscriptionPayload(stateSub, { value: "ajar-please" })).toEqual({
      kind: "unknown_state",
    });
  });

  it("refuses Object.prototype names in field paths and ignores inherited keys", () => {
    expect(
      MqttConfigSchema.safeParse({
        broker: { url: "mqtt://127.0.0.1:1883", username: "u", password: "p" },
        subscriptions: [
          {
            kind: "metric",
            id: "hr",
            topic: "health/hr",
            domain: "health",
            metric: "heart_rate",
            sensitivity: "secret",
            source: "watch",
            field: "constructor.hr",
          },
        ],
      }).success,
    ).toBe(false);
    const polluted = JSON.parse('{"sensors":{"hr":81}}') as {
      sensors: { hr: number };
    };
    Object.setPrototypeOf(polluted, { leaked: 99 });
    expect(
      parseMqttSubscriptionPayload(
        {
          kind: "metric",
          id: "hr",
          topic: "health/heart_rate",
          domain: "health",
          metric: "heart_rate",
          sensitivity: "secret",
          source: "watch",
          field: "leaked",
        },
        polluted,
      ),
    ).toEqual({ kind: "invalid" });
  });
});

describe("createMqttReceptionClock", () => {
  it("assigns distinct ISO instants to same-millisecond bursts", () => {
    const clock = createMqttReceptionClock();
    const stamps = [clock(), clock(), clock(), clock(), clock()];
    expect(new Set(stamps).size).toBe(5);
    expect(stamps.every((s) => /^\d{4}-\d{2}-\d{2}T/.test(s))).toBe(true);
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

const mqttConfigJson = JSON.stringify({
  broker: {
    url: "mqtt://127.0.0.1:1883",
    username: "u",
    password: "p",
  },
  subscriptions: [
    {
      kind: "metric",
      id: "hr",
      topic: "health/heart_rate",
      domain: "health",
      metric: "heart_rate",
      sensitivity: "secret",
      source: "watch",
    },
  ],
});

describe("readMqttCaFile", () => {
  it("loads broker.ca once with the same path trust as the config", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tonacle-mqtt-ca-"));
    const file = path.join(dir, "ca.pem");
    writeFileSync(file, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n", {
      mode: 0o600,
    });
    expect(readMqttCaFile(file).toString("utf8")).toContain("BEGIN CERTIFICATE");
    chmodSync(file, 0o644);
    expect(() => readMqttCaFile(file)).toThrow(/mode must deny group\/other/);
  });
});

describe("noteConflictBlockStderr", () => {
  it("escapes U+2028/U+2029 in domain and source", () => {
    resetConflictBlockStderrForTests();
    const lines: string[] = [];
    noteConflictBlockStderr("home\u2028x", "src\u2029y", "2026-01-01T00:00:00.000Z", Date.now(), (line) =>
      lines.push(line),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("\\u2028");
    expect(lines[0]).toContain("\\u2029");
    expect(lines[0]?.includes("\u2028")).toBe(false);
  });
});

describe("readMqttConfigFile", () => {
  it("loads a 0600 regular file owned by the current user", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tonacle-mqtt-mode-"));
    const file = path.join(dir, "mqtt.json");
    writeFileSync(file, mqttConfigJson, { mode: 0o600 });
    expect(readMqttConfigFile(file).subscriptions[0]?.id).toBe("hr");
  });

  it("refuses group/other mode bits via fstat on the open fd", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tonacle-mqtt-mode-"));
    const file = path.join(dir, "mqtt.json");
    writeFileSync(file, mqttConfigJson, { mode: 0o600 });
    chmodSync(file, 0o644);
    expect(() => readMqttConfigFile(file)).toThrow(/mode must deny group\/other/);
  });

  it("refuses a symlink even when the target is 0600", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tonacle-mqtt-link-"));
    const target = path.join(dir, "mqtt.json");
    const link = path.join(dir, "mqtt-link.json");
    writeFileSync(target, mqttConfigJson, { mode: 0o600 });
    symlinkSync(target, link);
    expect(() => readMqttConfigFile(link)).toThrow(/regular file|symlinks refused/);
  });

  it("refuses a file whose owner is not the expected uid", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tonacle-mqtt-uid-"));
    const file = path.join(dir, "mqtt.json");
    writeFileSync(file, mqttConfigJson, { mode: 0o600 });
    const uid = process.getuid?.();
    expect(uid).toBeTypeOf("number");
    expect(() => readMqttConfigFile(file, (uid ?? 0) + 1)).toThrow(/owned by the current user/);
  });

  it("refuses a FIFO via fstat S_ISREG", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tonacle-mqtt-fifo-"));
    const fifo = path.join(dir, "mqtt.fifo");
    execFileSync("mkfifo", [fifo], { stdio: "ignore" });
    expect(() => readMqttConfigFile(fifo)).toThrow(/regular file/);
  });

  it("distinguishes EACCES (not readable) from ELOOP (symlink)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tonacle-mqtt-eacces-"));
    const file = path.join(dir, "mqtt.json");
    writeFileSync(file, mqttConfigJson, { mode: 0o600 });
    chmodSync(file, 0o000);
    try {
      expect(() => readMqttConfigFile(file)).toThrow(/config not readable/);
    } finally {
      chmodSync(file, 0o600);
    }
    const link = path.join(dir, "mqtt-link.json");
    symlinkSync(file, link);
    expect(() => readMqttConfigFile(link)).toThrow(/symlinks refused/);
  });
});

describe("createMqttStderrGate", () => {
  it("escapes topic control characters and U+2028/U+2029 on stderr", () => {
    const lines: string[] = [];
    const gate = createMqttStderrGate(1_000, (line) => lines.push(line));
    gate.note("t/a\nFAKE", "retained", "s1", 1_000);
    gate.note("t/a\u001bFAKE", "retained", "s2", 1_000);
    gate.flush();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(JSON.stringify("t/a\nFAKE"));
    expect(lines[0]).toContain("+0 supprimés");
    expect(lines[1]).toContain("summary");
    expect(lines[1]).toMatch(/\+1 supprimés/);
    expect(lines.every((l) => !l.includes("\nFAKE"))).toBe(true);

    const ls = "rt/\u2028ls";
    const ps = "rt/\u2029ps";
    expect(JSON.stringify(ls)).toContain("\u2028");
    expect(escapeMqttTopicForStderr(ls)).toBe('"rt/\\u2028ls"');
    expect(escapeMqttTopicForStderr(ps)).toBe('"rt/\\u2029ps"');
    const zlLines: string[] = [];
    const zlGate = createMqttStderrGate(1_000, (line) => zlLines.push(line));
    zlGate.note(ls, "retained", "s1", 2_000);
    expect(zlLines[0]).toContain("\\u2028");
    expect(zlLines[0]?.includes("\u2028")).toBe(false);
  });

  it("bounds stderr lines across 64 flooded subscriptions", () => {
    const lines: string[] = [];
    const gate = createMqttStderrGate(1_000, (line) => lines.push(line));
    const t0 = 5_000;
    for (let i = 0; i < 64; i++) {
      gate.note(`t/${i}`, "rate_limited", `s${i}`, t0);
    }
    gate.flush();
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines.some((l) => l.includes("rate_limited"))).toBe(true);
    expect(lines.some((l) => l.includes("summary"))).toBe(true);
    expect(lines.at(-1)).toMatch(/\+63 supprimés/);
  });
});
