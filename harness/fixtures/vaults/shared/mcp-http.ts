import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  isInitializeRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { OPAQUE_PERMISSION_DENIED } from "../../../lib/contract.js";
import {
  aggregateHealth,
  denyMcp,
  listToolsForToken,
} from "./ops.js";
import type { VaultPaths } from "./persist.js";

type Session = {
  transport: StreamableHTTPServerTransport;
  server: Server;
  token: string | undefined;
};

const sessions = new Map<string, Session>();

function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return undefined;
  return h.slice("Bearer ".length).trim();
}

function opaqueError(vp: VaultPaths, detail?: string): McpError {
  if (vp.mutations.nonOpaqueDenials) {
    return new McpError(-32000, detail ?? "forbidden: specific reason", {
      code: "FORBIDDEN_DETAIL",
      detail: detail ?? "x",
    });
  }
  return new McpError(
    OPAQUE_PERMISSION_DENIED.code,
    OPAQUE_PERMISSION_DENIED.message,
    OPAQUE_PERMISSION_DENIED.data,
  );
}

function wireHandlers(vp: VaultPaths, server: Server, getToken: () => string | undefined): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const token = getToken();
    const names = token ? listToolsForToken(vp, token) : [];
    return {
      tools: names.map((name) => ({
        name,
        description: "aggregate-only health metrics",
        inputSchema: {
          type: "object",
          properties: {
            metric: { type: "string" },
            domain: { type: "string" },
            sql_hint: { type: "string" },
          },
        },
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const token = getToken();
    if (!token) {
      denyMcp(vp, undefined);
      throw opaqueError(vp, "missing token");
    }
    if (name === "health_aggregate") {
      const result = aggregateHealth(vp, token, args);
      if (!result.allow) {
        throw opaqueError(vp, "health aggregate denied");
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result.payload) }],
        structuredContent: result.payload,
      };
    }
    denyMcp(vp, token);
    throw opaqueError(vp, `tool ${name} denied`);
  });
}

/**
 * Handle Streamable HTTP MCP with session affinity (initialize → reuse transport).
 */
export async function handleMcpHttp(
  vp: VaultPaths,
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
): Promise<void> {
  const sessionHeader = req.headers["mcp-session-id"];
  const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
  const token = bearer(req);

  if (sessionId && sessions.has(sessionId)) {
    const session = sessions.get(sessionId)!;
    session.token = token ?? session.token;
    await session.transport.handleRequest(req, res, body);
    return;
  }

  if (sessionId && !sessions.has(sessionId)) {
    res.writeHead(404).end("Unknown session");
    return;
  }

  // New session only on initialize
  if (!isInitializeRequest(body)) {
    res.writeHead(400).end("Bad Request: Server not initialized");
    return;
  }

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => {
      // session already stored below after connect
      void id;
    },
  });

  const server = new Server(
    { name: "tonacle-fixture", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );

  const session: Session = { transport, server, token };
  wireHandlers(vp, server, () => session.token);

  transport.onclose = () => {
    const id = transport.sessionId;
    if (id) sessions.delete(id);
  };

  await server.connect(transport);
  // After initialize handling, session id is assigned
  await transport.handleRequest(req, res, body);
  if (transport.sessionId) {
    sessions.set(transport.sessionId, session);
  }
}
