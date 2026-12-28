import { createWorkspace, type HarnessWorkspace } from "./workspace.js";
import { startServer, type RunningServer } from "./server.js";
import { mintIngestToken, mintMcpToken } from "./cli.js";
import { writePolicyFile, healthAggregatePolicy } from "./fixtures.js";
import type { McpTokenPolicy } from "./contract.js";
import { connectMcp, type McpSession } from "./mcp.js";
import { assertNoCanaryLeaks } from "./canary.js";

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
 * Positive witness: a valid health aggregate token must successfully read aggregate data
 * on the SAME server. Refusal tests fail if the server is a universal denier.
 */
export async function positiveWitnessHealthRead(session: VaultSession): Promise<McpSession> {
  const { token } = await mintHealthAggregateToken(session);
  const mcp = await connectMcp(session.server.baseUrl, token);
  const tools = await mcp.client.listTools();
  const healthTool = tools.tools.find(
    (t) => t.name === "health_aggregate" || t.name === "health.query" || t.name.includes("health"),
  );
  if (!healthTool) {
    await mcp.close();
    throw new Error("positive witness failed: no health tool in tools/list");
  }
  const result = await mcp.client.callTool({
    name: healthTool.name,
    arguments: { metric: "heart_rate" },
  });
  const raw = JSON.stringify(result);
  mcp.captured.push(raw);
  if (raw.includes("PERMISSION_DENIED")) {
    await mcp.close();
    throw new Error("positive witness failed: health read denied");
  }
  // Must include fixed aggregate schema keys
  for (const key of ["count", "avg", "min", "max", "bucket"]) {
    if (!raw.includes(`"${key}"`)) {
      await mcp.close();
      throw new Error(`positive witness failed: missing aggregate field ${key}`);
    }
  }
  return mcp;
}
