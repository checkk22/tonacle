/**
 * Cleanup helpers for harness scenarios.
 * Scenarios must not use try/catch; lifecycle lives here.
 */
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { assertExactAggregate } from "./aggregate.js";
import { CRYPTO, WITNESS_EXPECTED_AGGREGATE } from "./contract.js";
import { deriveAuditKey } from "./crypto-probe.js";
import { dbPath } from "./disk.js";
import { connectMcp, type McpSession } from "./mcp.js";
import { startServer, type MasterKeyMode } from "./server.js";
import {
  assertRawMcpBodiesClean,
  bootVaultSession,
  openWitnessRead,
  type VaultSession,
} from "./session.js";
import { createWorkspace, type HarnessWorkspace } from "./workspace.js";

type Settled = { failed: false } | { failed: true; error: unknown };

async function settle(fn: () => Promise<void> | void): Promise<Settled> {
  try {
    await fn();
    return { failed: false };
  } catch (error) {
    return { failed: true, error };
  }
}

function settleSync<T>(fn: () => T): { failed: false; value: T } | { failed: true; error: unknown } {
  try {
    return { failed: false, value: fn() };
  } catch (error) {
    return { failed: true, error };
  }
}

function rethrow(body: Settled, cleanup: Settled): void {
  if (body.failed && cleanup.failed) {
    throw new AggregateError(
      [body.error, cleanup.error],
      "assertion and cleanup both failed",
    );
  }
  if (body.failed) throw body.error;
  if (cleanup.failed) throw cleanup.error;
}

/**
 * Run `body`, then `cleanup`. If both fail, throw AggregateError containing
 * both errors (body first, cleanup second). If only one fails, rethrow that one.
 */
export async function runWithCleanup(
  body: () => Promise<void>,
  cleanup: () => Promise<void> | void,
): Promise<void> {
  const bodyResult = await settle(body);
  const cleanupResult = await settle(cleanup);
  rethrow(bodyResult, cleanupResult);
}

export function runWithCleanupSync(body: () => void, cleanup: () => void): void {
  const bodyResult = settleSync(body);
  const cleanupResult = settleSync(cleanup);
  rethrow(bodyResult, cleanupResult);
}

/**
 * Positive witness: ingest known heart_rate series, then read aggregate and
 * require exact count/avg/bucket. A constant-zero fake vault must fail.
 */
export async function positiveWitnessHealthRead(session: VaultSession): Promise<McpSession> {
  const { mcp, result } = await openWitnessRead(session);
  const checked = settleSync(() => assertExactAggregate(result, WITNESS_EXPECTED_AGGREGATE));
  if (checked.failed) {
    rethrow(checked, await settle(() => mcp.close()));
  }
  return mcp;
}

export async function withVaultSession(
  fn: (session: VaultSession) => Promise<void>,
): Promise<void> {
  const session = await bootVaultSession();
  await runWithCleanup(async () => {
    await fn(session);
    // After the scenario's own assertions, scan every complete raw MCP body.
    assertRawMcpBodiesClean(session);
  }, () => session.stop());
}

export async function withMcpSession(
  session: VaultSession,
  token: string,
  fn: (mcp: McpSession) => Promise<void>,
): Promise<void> {
  const mcp = await connectMcp(session.server.baseUrl, token, session.rawMcpBodies);
  await withOpenMcp(mcp, fn);
}

export async function withOpenMcp(
  mcp: McpSession,
  fn: (mcp: McpSession) => Promise<void>,
): Promise<void> {
  await runWithCleanup(() => fn(mcp), () => mcp.close());
}

export async function withWorkspace(
  fn: (ws: HarnessWorkspace) => Promise<void>,
): Promise<void> {
  const ws = createWorkspace();
  await runWithCleanup(() => fn(ws), () => {
    ws.cleanup();
  });
}

export async function withOpenFd(
  path: string,
  fn: (fd: number) => Promise<void>,
): Promise<void> {
  const fd = openSync(path, "r");
  await runWithCleanup(
    () => fn(fd),
    () => {
      closeSync(fd);
    },
  );
}

export async function withTempServer(
  opts: {
    dataDir: string;
    masterKeyFile: string;
    readyFile: string;
    masterKeyMode?: MasterKeyMode;
    mqttConfigFile?: string;
    env?: NodeJS.ProcessEnv;
  },
  fn: (server: Awaited<ReturnType<typeof startServer>>) => Promise<void>,
): Promise<void> {
  const server = await startServer(opts);
  await runWithCleanup(() => fn(server), () => server.stop());
}

/** Serve must exit before ready when mqtt-config is refused (mode / schema). */
export async function assertServeRefusesToStart(opts: {
  dataDir: string;
  masterKeyFile: string;
  readyFile: string;
  mqttConfigFile: string;
}): Promise<void> {
  try {
    const server = await startServer(opts);
    await server.stop();
  } catch {
    return;
  }
  throw new Error("serve started but mqtt-config should have been refused");
}

/**
 * Hold an exclusive SQLCipher lock on audit.db so the next audit INSERT fails
 * after busy_timeout. Used to prove domain rollback when audit cannot commit.
 */
export async function withAuditWritesBlocked(
  session: VaultSession,
  fn: () => Promise<void>,
): Promise<void> {
  const master = readFileSync(session.ws.masterKeyFile, "utf8").trim();
  const keyHex = deriveAuditKey(master).toString("hex");
  const auditFile = dbPath(session.ws.dataDir, "audit");
  const script = `
    import Database from "better-sqlite3-multiple-ciphers";
    const db = new Database(process.env.TONACLE_AUDIT_LOCK_PATH);
    db.pragma("cipher='" + process.env.TONACLE_AUDIT_LOCK_CIPHER + "'");
    db.pragma("key=\\"x'" + process.env.TONACLE_AUDIT_LOCK_KEY + "'\\"");
    db.pragma("busy_timeout=15000");
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("READY\\n");
    setInterval(() => {}, 1 << 30);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      TONACLE_AUDIT_LOCK_PATH: auditFile,
      TONACLE_AUDIT_LOCK_CIPHER: CRYPTO.cipher,
      TONACLE_AUDIT_LOCK_KEY: keyHex,
    },
  });
  await new Promise<void>((resolve, reject) => {
    let buf = "";
    let ready = false;
    const timer = setTimeout(() => {
      reject(new Error("audit lock helper did not become ready"));
    }, 10_000);
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (!ready && buf.includes("READY")) {
        ready = true;
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", (code) => {
      if (ready) return;
      clearTimeout(timer);
      reject(new Error(`audit lock helper exited before READY (${code})`));
    });
  });
  await runWithCleanup(fn, () => {
    child.kill("SIGKILL");
  });
}
