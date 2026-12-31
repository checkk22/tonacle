/**
 * Cleanup helpers for harness scenarios.
 * Scenarios must not use try/catch; lifecycle lives here.
 */
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { assertExactAggregate } from "./aggregate.js";
import { runTonacle } from "./cli.js";
import { WITNESS_EXPECTED_AGGREGATE } from "./contract.js";
import { deriveAuditKey } from "./crypto-probe.js";
import { dbPath } from "./disk.js";
import { openSqlCipher, type SqlDb } from "./sqlcipher.js";
import { connectMcp, type McpSession } from "./mcp.js";
import {
  ServeStartRefusedError,
  startServer,
  type MasterKeyMode,
} from "./server.js";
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
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const session = await bootVaultSession(env);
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
    bin?: string;
  },
  fn: (server: Awaited<ReturnType<typeof startServer>>) => Promise<void>,
): Promise<void> {
  const server = await startServer(opts);
  await runWithCleanup(() => fn(server), () => server.stop());
}

/**
 * Serve must exit before ready (mqtt-config refused, inauthentic audit, …).
 * When `stderrIncludes` is set, every listed substring must appear in stderr.
 */
export async function assertServeRefusesToStart(opts: {
  dataDir: string;
  masterKeyFile: string;
  readyFile: string;
  mqttConfigFile?: string;
  bind?: string;
  publicPort?: number;
  containerBindAny?: boolean;
  env?: NodeJS.ProcessEnv;
  stderrIncludes?: string | readonly string[];
}): Promise<void> {
  try {
    const server = await startServer(opts);
    await server.stop();
  } catch (err) {
    if (err instanceof ServeStartRefusedError) {
      const needles =
        opts.stderrIncludes === undefined
          ? []
          : typeof opts.stderrIncludes === "string"
            ? [opts.stderrIncludes]
            : opts.stderrIncludes;
      for (const needle of needles) {
        if (!err.stderr.includes(needle)) {
          throw new Error(
            `serve refused but stderr missing ${JSON.stringify(needle)}: ${err.stderr}`,
          );
        }
      }
      return;
    }
    throw err;
  }
  // MQTT mutants (e.g. F18) match on "mqtt-config should have been refused";
  // container-bind mutants (I1) match the shorter phrase.
  throw new Error(
    opts.mqttConfigFile !== undefined
      ? "serve started but mqtt-config should have been refused"
      : "serve started but should have been refused",
  );
}

/**
 * A concurrent `serve` on the same data-dir must fail with
 * `serve lock unavailable` while another serve still holds the directory flock
 * (F5 during slowed MQTT stop). Uses the product binary via runTonacle.
 */
export async function assertServeLockUnavailable(opts: {
  dataDir: string;
  masterKeyFile: string;
  readyFile: string;
}): Promise<void> {
  const acquired = "second serve acquired the flock while the first was still stopping";
  let result: Awaited<ReturnType<typeof runTonacle>>;
  try {
    result = await runTonacle(
      [
        "serve",
        "--data-dir",
        opts.dataDir,
        "--master-key-file",
        opts.masterKeyFile,
        "--http-port",
        "0",
        "--ready-file",
        opts.readyFile,
      ],
      { timeoutMs: 5_000 },
    );
  } catch {
    // Timed-out serve means the flock was free (mutant) and serve stayed up.
    if (existsSync(opts.readyFile)) throw new Error(acquired);
    throw new Error(acquired);
  }
  if (existsSync(opts.readyFile)) throw new Error(acquired);
  if (result.stderr.includes("serve lock unavailable")) return;
  throw new Error(
    `expected serve lock unavailable; got code=${result.code} stderr=${JSON.stringify(result.stderr)}`,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertAuditLockHeld(auditFile: string, key: Buffer): void {
  const probe = openSqlCipher(auditFile, key);
  const begun = settleSync(() => {
    probe.pragma("busy_timeout=0");
    probe.exec("BEGIN IMMEDIATE");
  });
  const closed = settleSync(() => {
    probe.close();
  });
  if (!begun.failed) {
    throw new Error("audit lock was not held");
  }
  const message = errorMessage(begun.error).toLowerCase();
  if (!message.includes("locked") && !message.includes("busy")) {
    throw begun.error;
  }
  if (closed.failed) throw closed.error;
}

/**
 * Hold a SQLCipher RESERVED lock on audit.db so the next audit INSERT fails
 * after busy_timeout. Used to prove domain rollback when audit cannot commit.
 * The lock lives in this process so a helper child cannot drop it after READY.
 */
export async function withAuditWritesBlocked(
  session: VaultSession,
  fn: () => Promise<void>,
): Promise<void> {
  const master = readFileSync(session.ws.masterKeyFile, "utf8").trim();
  const key = deriveAuditKey(master);
  const auditFile = dbPath(session.ws.dataDir, "audit");
  const db: SqlDb = openSqlCipher(auditFile, key);
  db.pragma("busy_timeout=15000");
  db.exec("BEGIN IMMEDIATE");
  const held = settleSync(() => {
    assertAuditLockHeld(auditFile, key);
  });
  if (held.failed) {
    settleSync(() => {
      db.close();
    });
    throw held.error;
  }
  await runWithCleanup(fn, () => {
    db.exec("ROLLBACK");
    db.close();
  });
}
