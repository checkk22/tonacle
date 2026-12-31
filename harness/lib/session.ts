import { existsSync, unlinkSync } from "node:fs";
import { createWorkspace, type HarnessWorkspace } from "./workspace.js";
import { startServer, type RunningServer } from "./server.js";
import { mintIngestToken, mintMcpToken } from "./cli.js";
import { writePolicyFile, healthAggregatePolicy, witnessHealthEvents } from "./fixtures.js";
import { HEALTH_TOOL } from "./contract.js";
import { connectMcp, callToolCaptured, type McpSession } from "./mcp.js";
import { assertNoCanaryLeaks } from "./canary.js";
import { ingestEvent } from "./ingest.js";

export type VaultSession = {
  ws: HarnessWorkspace;
  server: RunningServer;
  tokens: string[];
  /** Every raw MCP response body received during this vault session. */
  rawMcpBodies: string[];
  stop: () => Promise<void>;
  canaryCheck: (extraChunks?: Array<{ where: string; text: string }>) => void;
};

export async function bootVaultSession(
  env?: NodeJS.ProcessEnv,
): Promise<VaultSession> {
  const ws = createWorkspace();
  const server = await startServer({
    dataDir: ws.dataDir,
    masterKeyFile: ws.masterKeyFile,
    readyFile: ws.readyFile,
    ...(env !== undefined ? { env } : {}),
  });
  const tokens: string[] = [];
  const rawMcpBodies: string[] = [];
  return {
    ws,
    server,
    tokens,
    rawMcpBodies,
    stop: async () => {
      await server.stop();
      ws.cleanup();
    },
    canaryCheck: (extraChunks = []) => {
      assertNoCanaryLeaks({
        dataDir: ws.dataDir,
        tokens,
        chunks: [
          { where: "server.stdout", text: server.stdout },
          { where: "server.stderr", text: server.stderr },
          ...extraChunks,
          ...rawMcpBodies.map((text) => ({ where: "mcp.raw", text })),
        ],
      });
    },
  };
}

export function assertRawMcpBodiesClean(
  session: Pick<VaultSession, "tokens" | "rawMcpBodies">,
): void {
  assertNoCanaryLeaks({
    tokens: session.tokens,
    chunks: session.rawMcpBodies.map((text) => ({ where: "mcp.raw", text })),
  });
}

export async function mintHealthAggregateToken(
  session: VaultSession,
  overrides: Record<string, unknown> = {},
): Promise<{ token: string; token_id: string; policyFile: string }> {
  const policy = healthAggregatePolicy(overrides);
  const policyFile = writePolicyFile(session.ws.root, policy);
  const minted = await mintMcpToken({
    dataDir: session.ws.dataDir,
    masterKeyFile: session.ws.masterKeyFile,
    policyFile,
  });
  session.tokens.push(minted.token);
  return { ...minted, policyFile };
}

export async function mintDomainIngestToken(
  session: VaultSession,
  domain: string,
  source: string,
): Promise<{ token: string; token_id: string }> {
  const minted = await mintIngestToken({
    dataDir: session.ws.dataDir,
    masterKeyFile: session.ws.masterKeyFile,
    domain,
    source,
  });
  session.tokens.push(minted.token);
  return minted;
}

/** Stop and relaunch serve on the same data dir (proves freeze survives restart). */
export async function restartVaultServer(
  session: VaultSession,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  await session.server.stop();
  if (existsSync(session.ws.readyFile)) unlinkSync(session.ws.readyFile);
  const server = await startServer({
    dataDir: session.ws.dataDir,
    masterKeyFile: session.ws.masterKeyFile,
    readyFile: session.ws.readyFile,
    ...(env !== undefined ? { env } : {}),
  });
  session.server = server;
  const cleanup = session.ws.cleanup;
  session.stop = async () => {
    await server.stop();
    cleanup();
  };
}

/** Wait until serve stderr contains `needle` (child pipe can lag the HTTP reply). */
export async function waitForServerStderr(
  session: VaultSession,
  needle: string,
  timeoutMs = 5_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (session.server.stderr.includes(needle)) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  throw new Error(`server stderr missing ${JSON.stringify(needle)}`);
}

export function countServerStderrOccurrences(
  session: VaultSession,
  needle: string,
): number {
  let count = 0;
  let from = 0;
  while (true) {
    const index = session.server.stderr.indexOf(needle, from);
    if (index < 0) return count;
    count += 1;
    from = index + needle.length;
  }
}

/** Internal: callers use `positiveWitnessHealthRead` from lifecycle.ts. */
export async function openWitnessRead(
  session: VaultSession,
): Promise<{ mcp: McpSession; result: unknown }> {
  const ingest = await mintDomainIngestToken(session, "health", "source-x");
  for (const ev of witnessHealthEvents()) {
    const res = await ingestEvent(session.server.baseUrl, ingest.token, ev);
    if (res.status >= 300) {
      throw new Error(`positive witness ingest failed: ${res.status} ${res.bodyText}`);
    }
  }

  const { token } = await mintHealthAggregateToken(session);
  const mcp = await connectMcp(session.server.baseUrl, token, session.rawMcpBodies);
  const tools = await mcp.client.listTools();
  const healthTool = tools.tools.find((t) => t.name === HEALTH_TOOL);
  if (!healthTool) {
    await mcp.close();
    throw new Error(`positive witness failed: no ${HEALTH_TOOL} in tools/list`);
  }
  const call = await callToolCaptured(mcp, HEALTH_TOOL, { metric: "heart_rate" });
  if (!call.ok) {
    await mcp.close();
    throw new Error(`positive witness failed: health read denied (${call.raw})`);
  }
  return { mcp, result: call.result };
}
