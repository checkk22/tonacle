import { createWorkspace, type HarnessWorkspace } from "./workspace.js";
import { startServer, type RunningServer } from "./server.js";
import { mintIngestToken, mintMcpToken } from "./cli.js";
import { writePolicyFile, healthAggregatePolicy, witnessHealthEvents } from "./fixtures.js";
import {
  HEALTH_TOOL,
  WITNESS_EXPECTED_AGGREGATE,
  type McpTokenPolicy,
} from "./contract.js";
import { connectMcp, callToolCaptured, type McpSession } from "./mcp.js";
import { assertNoCanaryLeaks } from "./canary.js";
import { assertExactAggregate } from "./aggregate.js";
import { ingestEvent } from "./ingest.js";

export type VaultSession = {
  ws: HarnessWorkspace;
  server: RunningServer;
  tokens: string[];
  stop: () => Promise<void>;
  canaryCheck: (extraChunks?: Array<{ where: string; text: string }>) => void;
};

export async function bootVaultSession(): Promise<VaultSession> {
  const ws = createWorkspace();
  const server = await startServer({
    dataDir: ws.dataDir,
    masterKeyFile: ws.masterKeyFile,
    readyFile: ws.readyFile,
  });
  const tokens: string[] = [];
  return {
    ws,
    server,
    tokens,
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
        ],
      });
    },
  };
}

export async function mintHealthAggregateToken(
  session: VaultSession,
  overrides: Partial<McpTokenPolicy> = {},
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

/**
 * Positive witness: ingest known heart_rate series, then read aggregate and
 * require exact count/avg/min/max. A constant-zero fake vault must fail.
 */
export async function positiveWitnessHealthRead(session: VaultSession): Promise<McpSession> {
  const ingest = await mintDomainIngestToken(session, "health", "source-x");
  for (const ev of witnessHealthEvents()) {
    const res = await ingestEvent(session.server.baseUrl, ingest.token, ev);
    if (res.status >= 300) {
      throw new Error(`positive witness ingest failed: ${res.status} ${res.bodyText}`);
    }
  }

  const { token } = await mintHealthAggregateToken(session);
  const mcp = await connectMcp(session.server.baseUrl, token);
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
  let asserted = false;
  try {
    assertExactAggregate(call.result, WITNESS_EXPECTED_AGGREGATE);
    asserted = true;
  } finally {
    if (!asserted) await mcp.close();
  }
  return mcp;
}
