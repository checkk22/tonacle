/**
 * Cleanup helpers for harness scenarios.
 * Scenarios must not use try/catch; lifecycle lives here.
 */
import { closeSync, openSync } from "node:fs";
import { connectMcp, type McpSession } from "./mcp.js";
import { startServer, type MasterKeyMode } from "./server.js";
import {
  bootVaultSession,
  type VaultSession,
} from "./session.js";
import { createWorkspace, type HarnessWorkspace } from "./workspace.js";

/**
 * Run `body`, then `cleanup`. If both fail, throw AggregateError containing
 * both errors (body first, cleanup second). If only one fails, rethrow that one.
 */
export async function runWithCleanup(
  body: () => Promise<void>,
  cleanup: () => Promise<void> | void,
): Promise<void> {
  let bodyError: unknown;
  let bodyFailed = false;
  try {
    await body();
  } catch (err) {
    bodyFailed = true;
    bodyError = err;
  }

  let cleanupError: unknown;
  let cleanupFailed = false;
  try {
    await cleanup();
  } catch (err) {
    cleanupFailed = true;
    cleanupError = err;
  }

  if (bodyFailed && cleanupFailed) {
    throw new AggregateError(
      [bodyError, cleanupError],
      "assertion and cleanup both failed",
    );
  }
  if (bodyFailed) throw bodyError;
  if (cleanupFailed) throw cleanupError;
}

export async function withVaultSession(
  fn: (session: VaultSession) => Promise<void>,
): Promise<void> {
  const session = await bootVaultSession();
  await runWithCleanup(() => fn(session), () => session.stop());
}

export async function withMcpSession(
  session: VaultSession,
  token: string,
  fn: (mcp: McpSession) => Promise<void>,
): Promise<void> {
  const mcp = await connectMcp(session.server.baseUrl, token);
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
  },
  fn: (server: Awaited<ReturnType<typeof startServer>>) => Promise<void>,
): Promise<void> {
  const server = await startServer(opts);
  await runWithCleanup(() => fn(server), () => server.stop());
}
