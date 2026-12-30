#!/usr/bin/env node
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { MasterKeySource } from "./contracts/keys.js";
import {
  assertHttpBind,
  containerBindWarning,
  detectInContainer,
  isContainerBind,
  startServer,
} from "./vault/http.js";
import { keyProvider } from "./vault/keys.js";
import { startMqttBridge, type MqttBridge } from "./vault/mqtt-bridge.js";
import { readMqttConfigFile } from "./vault/mqtt-config-file.js";
import {
  createServeLifecycle,
  mqttStopDelayMs,
} from "./vault/serve-lifecycle.js";
import {
  acquireServeLock,
  tryAcquireExclusiveServeLock,
  type HeldServeLock,
} from "./vault/serve-lock.js";
import {
  assertDataDirPathSafe,
  DATA_DIR_NOT_FOUND,
} from "./storage/schema-check.js";
import { AuditStateDesyncError } from "./vault/audit.js";
import { openVault, type Vault } from "./vault/vault.js";

const USAGE =
  "usage: tonacle serve | tonacle admin <mint-mcp-token|mint-ingest-token|rotate-token|revoke-token|verify-audit|import-csv|import-apple-health|reset-audit>";

const str = { type: "string" } as const;
const bool = { type: "boolean" } as const;

function parse(argv: string[]) {
  if (argv.some((a) => a === "--master-key" || a.startsWith("--master-key="))) {
    throw new Error("--master-key is forbidden; use a file, fd or stdin");
  }
  if (process.env["TONACLE_MASTER_KEY"] !== undefined || process.env["MASTER_KEY"] !== undefined) {
    throw new Error("master key in the environment is forbidden");
  }
  if (argv.some((a) => a === "--http-host" || a.startsWith("--http-host="))) {
    throw new Error("--http-host is removed; use --http-bind and optional --public-port");
  }
  if (argv.some((a) => a === "--listen-in-container" || a.startsWith("--listen-in-container="))) {
    throw new Error(
      "--listen-in-container is removed; use --http-bind 0.0.0.0 --public-port <port> --container-bind-any",
    );
  }
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "data-dir": str,
        "master-key-file": str,
        "master-key-fd": str,
        "master-key-stdin": bool,
        "http-bind": str,
        "http-port": str,
        "public-port": str,
        "container-bind-any": bool,
        "ready-file": str,
        "policy-file": str,
        "mqtt-config": str,
        domain: str,
        source: str,
        sensitivity: str,
        file: str,
        "expires-at": str,
        "token-id": str,
        "acknowledge-loss": bool,
        "allow-older-export": bool,
        json: bool,
      },
    });
  } catch {
    // parseArgs may echo user input, which could be a misplaced secret.
    throw new Error(`invalid arguments\n${USAGE}`);
  }
}

type Flags = ReturnType<typeof parse>["values"];

function need(flags: Flags, name: keyof Flags): string {
  const value = flags[name];
  if (typeof value !== "string" || value === "") throw new Error(`--${name} is required`);
  return value;
}

function integer(value: string, name: string, max: number): number {
  if (!/^\d+$/.test(value) || Number(value) > max) throw new Error(`invalid --${name}`);
  return Number(value);
}

function keySource(flags: Flags): MasterKeySource {
  const sources: MasterKeySource[] = [];
  const file = flags["master-key-file"];
  const fd = flags["master-key-fd"];
  if (file !== undefined) sources.push({ via: "file", path: file, mode: 0o600 });
  if (fd !== undefined) sources.push({ via: "fd", fd: integer(fd, "master-key-fd", 65535) });
  if (flags["master-key-stdin"]) sources.push({ via: "stdin" });
  const [only] = sources;
  if (!only || sources.length > 1) {
    throw new Error("provide exactly one of --master-key-file, --master-key-fd, --master-key-stdin");
  }
  return only;
}

function readPolicy(file: string): unknown {
  const text = readFileSync(file, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("policy file is not valid JSON");
  }
}

type AdminFn = (vault: Vault, flags: Flags, positionalFile?: string) => unknown | Promise<unknown>;

const admin: Record<string, AdminFn> = {
  "mint-mcp-token": (v, f) => v.tokens.mintMcp(readPolicy(need(f, "policy-file"))),
  "mint-ingest-token": (v, f) =>
    v.tokens.mintIngest(need(f, "domain"), need(f, "source"), f["expires-at"]),
  "rotate-token": (v, f) =>
    v.rotateMcpToken(need(f, "token-id"), readPolicy(need(f, "policy-file"))),
  "revoke-token": (v, f) => {
    v.tokens.revoke(need(f, "token-id"));
    return { ok: true };
  },
  "verify-audit": (v) => {
    const result = v.audit.verify();
    if (!result.ok) process.exitCode = 1;
    return result;
  },
  "import-csv": (v, f) =>
    v.importCsv({
      domain: need(f, "domain"),
      source: need(f, "source"),
      sensitivity: need(f, "sensitivity"),
      file: need(f, "file"),
    }),
  "import-apple-health": (v, f, positionalFile) => {
    if (f.source !== undefined) {
      throw new Error("import-apple-health does not accept --source");
    }
    const file = positionalFile ?? (typeof f.file === "string" ? f.file : "");
    if (file === "") throw new Error("import-apple-health requires an export.xml or export.zip path");
    return v.importAppleHealth({
      file,
      allowOlderExport: f["allow-older-export"] === true,
    });
  },
  "reset-audit": (v, f) => {
    if (!f["acknowledge-loss"]) {
      throw new Error("reset-audit requires --acknowledge-loss");
    }
    return v.resetAudit();
  },
};

async function main(argv: string[]): Promise<void> {
  const { values: flags, positionals } = parse(argv);
  const [command, sub, ...extra] = positionals;
  const run = sub !== undefined && Object.hasOwn(admin, sub) ? admin[sub] : undefined;
  const serving = command === "serve" && sub === undefined;
  const applePath = sub === "import-apple-health" && extra.length === 1 ? extra[0] : undefined;
  const adminOk =
    command === "admin" &&
    run &&
    (extra.length === 0 || (sub === "import-apple-health" && extra.length === 1));
  if (!serving && !adminOk) throw new Error(USAGE);

  const dataDir = need(flags, "data-dir");
  assertDataDirPathSafe(dataDir);
  const source = keySource(flags);
  const bind = flags["http-bind"] ?? "127.0.0.1";
  const listenPort = integer(flags["http-port"] ?? "0", "http-port", 65535);
  const publicPortRaw = flags["public-port"];
  const publicPort =
    publicPortRaw !== undefined ? integer(publicPortRaw, "public-port", 65535) : undefined;
  const containerBindAny = flags["container-bind-any"] === true;
  const inContainer = detectInContainer();
  assertHttpBind({
    bind,
    listenPort,
    ...(publicPort !== undefined ? { publicPort } : {}),
    containerBindAny,
    inContainer,
  });
  if (isContainerBind(bind) && publicPort !== undefined) {
    process.stderr.write(containerBindWarning(bind, publicPort));
  }

  // Admin commands never initialize a vault: refuse a missing data-dir
  // before any lock, mkdir, or database open. Only `serve` may create it.
  if (!serving && !existsSync(dataDir)) {
    throw new Error(DATA_DIR_NOT_FOUND);
  }

  if (sub === "reset-audit") {
    if (!flags["acknowledge-loss"]) {
      throw new Error("reset-audit requires --acknowledge-loss");
    }
  }

  const life = createServeLifecycle();
  let serveLock: HeldServeLock | undefined;

  if (serving) {
    // Flock before any vault write (openVault creates DBs) and before MQTT.
    serveLock = await acquireServeLock(dataDir);
    life.push({
      name: "flock",
      release: () => {
        const releasing = serveLock?.release();
        serveLock = undefined;
        return releasing;
      },
    });
  } else if (sub === "reset-audit") {
    serveLock = await tryAcquireExclusiveServeLock(dataDir);
    if (serveLock === undefined) {
      throw new Error("refuse reset-audit while serve is running");
    }
  }

  let vault: Vault;
  try {
    vault = openVault(dataDir, await keyProvider.resolveMasterKey(source), {
      auditChainVerify: sub === "verify-audit",
      allowAuditReset: sub === "reset-audit",
      // Only serve may create a vault; admin/import refuse an empty data-dir.
      requireExistingVault: !serving,
    });
  } catch (err) {
    await serveLock?.release();
    serveLock = undefined;
    throw err;
  }

  if (serving) {
    life.push({
      name: "vault",
      release: () => {
        try {
          vault.close();
        } catch {
          // ignore
        }
      },
    });
  }

  if (!serving && run) {
    try {
      process.stdout.write(`${JSON.stringify(await run(vault, flags, applePath))}\n`);
    } finally {
      vault.close();
      await serveLock?.release();
      serveLock = undefined;
    }
    return;
  }

  let mqttBridge: MqttBridge | undefined;
  let stopping = false;
  const stop = (exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    // LIFO: HTTP → MQTT → vault → flock. On hang, process.exit drops the
    // flock via stdin-pipe death — never release flock before the others.
    life.stop().then(
      () => {
        process.exit(exitCode);
      },
      () => {
        process.exit(exitCode);
      },
    );
    setTimeout(() => {
      process.exit(exitCode);
    }, 5_000);
  };

  try {
    const mqttConfigPath = flags["mqtt-config"];
    if (mqttConfigPath !== undefined) {
      const mqttConfig = readMqttConfigFile(mqttConfigPath);
      mqttBridge = startMqttBridge(mqttConfig, {
        ingestPoint: (sub, occurred_at, value) => vault.ingestMqttPoint(sub, occurred_at, value),
        ingestState: (sub, occurred_at, value) => vault.ingestMqttState(sub, occurred_at, value),
        audit: (decision, token_id) => {
          try {
            vault.audit.appendNow({ decision, token_id, ts: new Date().toISOString() });
          } catch (err) {
            if (err instanceof AuditStateDesyncError) {
              process.stderr.write(`${err.message}\n`);
              stop(1);
            }
            throw err;
          }
        },
      });
      life.push({
        name: "mqtt",
        release: async () => {
          const wait = mqttStopDelayMs();
          if (wait > 0) await delay(wait);
          if (mqttBridge) await mqttBridge.stop();
        },
      });
    }
  } catch (err) {
    await life.stop();
    throw err;
  }

  const server = await startServer(vault, bind, listenPort, {
    ...(publicPort !== undefined ? { publicPort } : {}),
    containerBindAny,
    inContainer,
    onAuditDesync: () => stop(1),
  });
  life.push({
    name: "http",
    release: () => server.close(),
  });

  const ready = `${JSON.stringify({
    port: server.port,
    publicPort: server.publicPort,
    baseUrl: server.baseUrl,
  })}\n`;
  const readyFile = flags["ready-file"];
  if (readyFile) {
    writeFileSync(`${readyFile}.tmp`, ready, { mode: 0o600 });
    renameSync(`${readyFile}.tmp`, readyFile);
  } else {
    process.stdout.write(ready);
  }

  process.once("SIGTERM", () => stop(0));
  process.once("SIGINT", () => stop(0));
}

main(process.argv.slice(2)).catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : "error"}\n`);
  process.exit(1);
});
