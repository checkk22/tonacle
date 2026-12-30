/**
 * Black-box MQTT helpers for harness scenarios (aedes broker + mqtt.js client).
 * Product modules are never imported.
 */
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Aedes } from "aedes";
import mqtt from "mqtt";
import { runWithCleanup } from "./lifecycle.js";

export const HARNESS_MQTT_REJECT_PREFIX = "mqtt:reject:";
export const HARNESS_MQTT_ALLOW_PREFIX = "mqtt:allow:";
export const HARNESS_MQTT_RATE_LIMITED_PREFIX = "mqtt:rate_limited:";
export const HARNESS_MQTT_TOPIC = "tonacle/health/heart_rate";
export const HARNESS_MQTT_SOURCE = "mqtt-harness";
export const HARNESS_MQTT_SUB_ID = "hr";

export type MqttBrokerHandle = {
  port: number;
  url: string;
  stop: () => Promise<void>;
  /** Stop accepting connections without ending the vault process. */
  pause: () => Promise<void>;
  /** Bind again on the same port after pause. */
  resume: () => Promise<void>;
  /** Resolves once at least one client has subscribed (vault bridge ready). */
  waitForSubscriber: () => Promise<void>;
  /** Reset the subscriber counter used by waitForSubscriber. */
  resetSubscriberCount: () => void;
  /** Client ids that have published at least one packet. */
  publisherIds: () => string[];
  /** Client ids that have subscribed. */
  subscriberIds: () => string[];
};

export type HarnessMqttMetricSub = {
  kind: "metric";
  id: string;
  topic: string;
  domain: "health" | "finance" | "home" | "docs";
  metric: string;
  sensitivity: "secret" | "internal" | "top_secret" | "public";
  source: string;
  field?: string;
  max_rejects_per_window?: number;
  max_accepts_per_window?: number;
  window_ms?: number;
};

export type HarnessMqttStateSub = {
  kind: "state";
  id: string;
  topic: string;
  domain: "health" | "finance" | "home" | "docs";
  state: string;
  values: string[];
  sensitivity: "secret" | "internal" | "top_secret" | "public";
  source: string;
  field?: string;
  max_rejects_per_window?: number;
  max_accepts_per_window?: number;
  window_ms?: number;
};

export type HarnessMqttConfig = {
  broker: { url: string; username: string; password: string; ca?: string };
  subscriptions: Array<HarnessMqttMetricSub | HarnessMqttStateSub>;
};

export function writeMqttConfigFile(
  dir: string,
  config: HarnessMqttConfig,
  name = "mqtt.json",
  mode = 0o600,
): string {
  const file = path.join(dir, name);
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode });
  return file;
}

/** Symlink to a 0600 mqtt-config; serve must refuse O_NOFOLLOW. */
export function writeMqttConfigSymlink(
  dir: string,
  config: HarnessMqttConfig,
): string {
  const target = writeMqttConfigFile(dir, config, "mqtt-target.json", 0o600);
  const link = path.join(dir, "mqtt-link.json");
  symlinkSync(target, link);
  return link;
}

export function healthMqttConfig(brokerUrl: string): HarnessMqttConfig {
  return {
    broker: {
      url: brokerUrl,
      username: "tonacle",
      password: "harness-mqtt-password",
    },
    subscriptions: [
      {
        kind: "metric",
        id: HARNESS_MQTT_SUB_ID,
        topic: HARNESS_MQTT_TOPIC,
        domain: "health",
        metric: "heart_rate",
        sensitivity: "secret",
        source: HARNESS_MQTT_SOURCE,
      },
    ],
  };
}

type TrackedServer = {
  server: Server;
  destroyClients: () => void;
};

export type MqttBrokerOptions = {
  /**
   * When set, vault clients connect through a half-open TCP proxy that delays
   * sending FIN back by this many ms after the client starts closing. Product
   * MQTT stop waits on stream `close`, so F5 can prove the serve flock stays
   * held during a slowed MQTT stop — no product env hook, no fixture vault.
   */
  disconnectDelayMs?: number;
};

async function listenTcp(broker: Aedes, host: string, port: number): Promise<TrackedServer> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
    broker.handle(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    server,
    destroyClients: () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
    },
  };
}

/**
 * Proxy in front of the real broker: allowHalfOpen so a client FIN does not
 * immediately complete the client's close; reply FIN after delayMs.
 */
async function listenDisconnectDelayProxy(
  host: string,
  upstreamPort: number,
  delayMs: number,
): Promise<TrackedServer> {
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (clientSock) => {
    sockets.add(clientSock);
    const upstream = createConnection({
      host,
      port: upstreamPort,
      allowHalfOpen: true,
    });
    sockets.add(upstream);
    const drop = (s: Socket) => {
      sockets.delete(s);
    };
    clientSock.on("close", () => drop(clientSock));
    upstream.on("close", () => drop(upstream));
    clientSock.on("error", () => undefined);
    upstream.on("error", () => undefined);
    // end:false — otherwise pipe would FIN the peer immediately and defeat the delay.
    clientSock.pipe(upstream, { end: false });
    upstream.pipe(clientSock, { end: false });
    let closing = false;
    const closeBoth = () => {
      if (closing) return;
      closing = true;
      setTimeout(() => {
        try {
          clientSock.end();
        } catch {
          // ignore
        }
        try {
          upstream.end();
        } catch {
          // ignore
        }
        setTimeout(() => {
          clientSock.destroy();
          upstream.destroy();
        }, 50);
      }, delayMs);
    };
    clientSock.on("end", closeBoth);
    upstream.on("end", closeBoth);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    server,
    destroyClients: () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
    },
  };
}

export async function startMqttBroker(
  host = "127.0.0.1",
  opts: MqttBrokerOptions = {},
): Promise<MqttBrokerHandle> {
  const broker = new Aedes();
  await broker.listen();
  let subscribers = 0;
  const publisherIds = new Set<string>();
  const subscriberIds = new Set<string>();
  broker.on("subscribe", (_subs, client) => {
    subscribers += 1;
    if (client?.id) subscriberIds.add(client.id);
  });
  broker.on("publish", (_packet, client) => {
    if (client?.id) publisherIds.add(client.id);
  });
  let tracked = await listenTcp(broker, host, 0);
  const innerAddress = tracked.server.address();
  if (!innerAddress || typeof innerAddress === "string") {
    throw new Error("mqtt broker bind failed");
  }
  const delayMs = opts.disconnectDelayMs ?? 0;
  let proxy: TrackedServer | undefined;
  let publicPort = innerAddress.port;
  if (delayMs > 0) {
    proxy = await listenDisconnectDelayProxy(host, innerAddress.port, delayMs);
    const proxyAddress = proxy.server.address();
    if (!proxyAddress || typeof proxyAddress === "string") {
      throw new Error("mqtt disconnect-delay proxy bind failed");
    }
    publicPort = proxyAddress.port;
  }
  const url = `mqtt://${host}:${publicPort}`;

  return {
    port: publicPort,
    url,
    waitForSubscriber: () =>
      waitUntil(() => subscribers > 0, { timeoutMs: 15_000, label: "mqtt subscriber" }),
    resetSubscriberCount: () => {
      subscribers = 0;
    },
    publisherIds: () => [...publisherIds],
    subscriberIds: () => [...subscriberIds],
    pause: async () => {
      // F5 delay-proxy brokers are never paused; destroy proxy first if present.
      proxy?.destroyClients();
      tracked.destroyClients();
      if (proxy) {
        await new Promise<void>((resolve, reject) => {
          proxy!.server.close((err) => (err ? reject(err) : resolve()));
        });
        proxy = undefined;
      }
      await new Promise<void>((resolve, reject) => {
        tracked.server.close((err) => (err ? reject(err) : resolve()));
      });
    },
    resume: async () => {
      tracked = await listenTcp(broker, host, innerAddress.port);
      // Delay proxy is F5-only and not used with pause/resume (F1).
    },
    stop: async () => {
      proxy?.destroyClients();
      tracked.destroyClients();
      await new Promise<void>((resolve) => {
        broker.close(() => resolve());
      });
      if (proxy) {
        await new Promise<void>((resolve) => {
          proxy!.server.close(() => resolve());
        });
      }
      await new Promise<void>((resolve) => {
        tracked.server.close(() => resolve());
      });
    },
  };
}

export async function withMqttBroker(
  fn: (broker: MqttBrokerHandle) => Promise<void>,
  opts: MqttBrokerOptions = {},
): Promise<void> {
  const broker = await startMqttBroker("127.0.0.1", opts);
  await runWithCleanup(() => fn(broker), () => broker.stop());
}

export async function publishMqttJson(
  brokerUrl: string,
  topic: string,
  body: unknown,
  opts: { username: string; password: string; retain?: boolean },
): Promise<void> {
  const client = await connectPublisher(brokerUrl, opts);
  await runWithCleanup(
    async () => {
      const payload = Buffer.from(JSON.stringify(body), "utf8");
      await publishAndFlush(client, topic, payload, opts.retain === true);
    },
    () => endClient(client),
  );
}

export async function publishMqttRaw(
  brokerUrl: string,
  topic: string,
  payload: Buffer | string,
  opts: { username: string; password: string; retain?: boolean },
): Promise<void> {
  const client = await connectPublisher(brokerUrl, opts);
  await runWithCleanup(
    async () => {
      await publishAndFlush(client, topic, payload, opts.retain === true);
    },
    () => endClient(client),
  );
}

function connectPublisher(
  brokerUrl: string,
  opts: { username: string; password: string },
): Promise<mqtt.MqttClient> {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect(brokerUrl, {
      username: opts.username,
      password: opts.password,
      reconnectPeriod: 0,
      connectTimeout: 5_000,
    });
    const onError = (err: Error) => {
      client.removeAllListeners();
      client.end(true);
      reject(err);
    };
    client.once("error", onError);
    client.once("connect", () => {
      client.off("error", onError);
      resolve(client);
    });
  });
}

function publishAndFlush(
  client: mqtt.MqttClient,
  topic: string,
  payload: Buffer | string,
  retain = false,
): Promise<void> {
  return new Promise((resolve, reject) => {
    client.publish(topic, payload, { qos: 0, retain }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function endClient(client: mqtt.MqttClient): Promise<void> {
  // Let the event loop flush the QoS 0 write before tearing down the socket.
  await delay(50);
  await new Promise<void>((resolve) => {
    client.end(false, {}, () => resolve());
    setTimeout(() => {
      client.end(true);
      resolve();
    }, 2_000);
  });
}

/** Wait until `probe` succeeds or timeout. */
export async function waitUntil(
  probe: () => Promise<boolean> | boolean,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const intervalMs = opts.intervalMs ?? 100;
  const label = opts.label ?? "condition";
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await probe()) return;
    await delay(intervalMs);
  }
  throw new Error(`waitUntil timed out: ${label}`);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function mqttRejectAuditId(reason: string, subId: string): string {
  return `${HARNESS_MQTT_REJECT_PREFIX}${reason}:sub:${subId}`;
}

export function mqttAllowAuditId(subId: string): string {
  return `${HARNESS_MQTT_ALLOW_PREFIX}sub:${subId}`;
}

export function mqttRateLimitedAuditId(subId: string, count: number): string {
  return `${HARNESS_MQTT_RATE_LIMITED_PREFIX}sub:${subId}:n=${count}`;
}

const WITNESS_VALUES = [60, 70, 80, 90, 100] as const;

/** Publishes the known heart_rate witness series over MQTT (one connection). */
export async function publishMqttWitnessSeries(
  brokerUrl: string,
  opts: { username: string; password: string; topic?: string },
): Promise<void> {
  const topic = opts.topic ?? HARNESS_MQTT_TOPIC;
  const client = await connectPublisher(brokerUrl, opts);
  await runWithCleanup(
    async () => {
      for (let i = 0; i < WITNESS_VALUES.length; i += 1) {
        const value = WITNESS_VALUES[i];
        if (value === undefined) throw new Error("witness series exhausted");
        await publishAndFlush(
          client,
          topic,
          Buffer.from(
            JSON.stringify({ value }),
            "utf8",
          ),
        );
      }
    },
    () => endClient(client),
  );
}

/** Publishes many raw payloads on one connection (rate-limit / flood tests). */
export async function publishMqttRawBurst(
  brokerUrl: string,
  topic: string,
  payloads: readonly (Buffer | string)[],
  opts: { username: string; password: string },
): Promise<void> {
  const client = await connectPublisher(brokerUrl, opts);
  await runWithCleanup(
    async () => {
      for (const payload of payloads) {
        await publishAndFlush(client, topic, payload);
      }
    },
    () => endClient(client),
  );
}
