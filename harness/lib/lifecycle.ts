/**
 * Cleanup helpers for harness scenarios.
 * Scenarios must not use try/catch; lifecycle lives here (or in afterEach).
 */
import { closeSync, openSync } from "node:fs";
import { connectMcp, type McpSession } from "./mcp.js";
import { startServer, type MasterKeyMode } from "./server.js";
import {
  bootVaultSession,
  type VaultSession,
} from "./session.js";
import { createWorkspace, type HarnessWorkspace } from "./workspace.js";

export async function withVaultSession(
  fn: (session: VaultSession) => Promise<void>,
): Promise<void> {
  const session = await bootVaultSession();
  try {
    await fn(session);
  } finally {
    await session.stop();
  }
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
  try {
    await fn(mcp);
  } finally {
    await mcp.close();
  }
}

export async function withWorkspace(
  fn: (ws: HarnessWorkspace) => Promise<void>,
): Promise<void> {
  const ws = createWorkspace();
  try {
    await fn(ws);
  } finally {
    ws.cleanup();
  }
}

export async function withOpenFd(
  path: string,
  fn: (fd: number) => Promise<void>,
): Promise<void> {
  const fd = openSync(path, "r");
  try {
    await fn(fd);
  } finally {
    closeSync(fd);
  }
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
  try {
    await fn(server);
  } finally {
    await server.stop();
  }
}
