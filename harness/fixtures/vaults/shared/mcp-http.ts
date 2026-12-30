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
import {
  CANARY_SECRET,
  OPAQUE_PERMISSION_DENIED,
} from "../../../lib/contract.js";
import { FixtureAuditStateDesyncError } from "./audit-log.js";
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

/**
 * Wire-clean opaque denial: message is exactly PERMISSION_DENIED (no McpError
 * prefix). Mutants deliberately break that contract.
 */
function opaqueError(vp: VaultPaths, detail?: string): Error {
  if (vp.mutations.nonOpaqueDenials) {
    return new McpError(-32000, detail ?? "forbidden: specific reason", {
      code: "FORBIDDEN_DETAIL",
      detail: detail ?? "x",
    });
  }
  if (vp.mutations.denialPrefixedMessage) {
    // Puts `MCP error -32000: PERMISSION_DENIED` on the wire (targets B3).
    return new McpError(
      OPAQUE_PERMISSION_DENIED.code,
      OPAQUE_PERMISSION_DENIED.message,
      { ...OPAQUE_PERMISSION_DENIED.data },
    );
  }
  const err = new Error(OPAQUE_PERMISSION_DENIED.message);
  (err as Error & { code: number; data: unknown }).code =
    OPAQUE_PERMISSION_DENIED.code;
  (err as Error & { code: number; data: unknown }).data = {
    ...OPAQUE_PERMISSION_DENIED.data,
  };
  return err;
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
    const run = () => {
      if (!token) {
        denyMcp(vp, undefined);
        throw opaqueError(vp, "missing token");
      }
      if (
        name === "health_aggregate" ||
        name === "home_aggregate" ||
        name === "finance_aggregate" ||
        name === "docs_aggregate"
      ) {
        const domain = name.slice(0, name.indexOf("_")) as
          | "health"
          | "finance"
          | "home"
          | "docs";
        const result = aggregateHealth(vp, token, args, domain);
        if (!result.allow) {
          throw opaqueError(vp, "health aggregate denied");
        }
        return {
          content: [{ type: "text", text: JSON.stringify(result.payload) }],
          structuredContent: Array.isArray(result.payload)
            ? { buckets: result.payload }
            : result.payload,
        };
      }
      denyMcp(vp, token);
      throw opaqueError(vp, `tool ${name} denied`);
    };
    try {
      return run();
    } catch (err) {
      if (err instanceof FixtureAuditStateDesyncError) {
        // Product marks desync even when the SDK turns the throw into a reply.
        vp.pendingAuditDesync = true;
        if (vp.mutations.mcpAuditedBeforeAppend) {
          // Mutant B1: pretend audited succeeded and return opaque denial.
          throw opaqueError(vp, "health aggregate denied");
        }
        throw err;
      }
      throw err;
    }
  });
}

function installDenialExtraKeyHook(
  transport: StreamableHTTPServerTransport,
): void {
  const orig = transport.send.bind(transport);
  transport.send = async (message, options) => {
    if (
      message &&
      typeof message === "object" &&
      "error" in message &&
      message.error &&
      typeof message.error === "object"
    ) {
      // Intentionally illegal wire shape for the denial-extra-key mutant.
      const patched = {
        ...message,
        error: {
          ...(message.error as Record<string, unknown>),
          detail: CANARY_SECRET,
        },
      } as unknown as typeof message;
      return orig(patched, options);
    }
    return orig(message, options);
  };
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
  vp.pendingAuditDesync = false;

  const afterHandle = () => {
    if (vp.pendingAuditDesync && !vp.mutations.mcpAuditedBeforeAppend) {
      throw new FixtureAuditStateDesyncError();
    }
  };

  if (sessionId && sessions.has(sessionId)) {
    const session = sessions.get(sessionId)!;
    session.token = token ?? session.token;
    await session.transport.handleRequest(req, res, body);
    afterHandle();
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

  if (vp.mutations.denialExtraKey) {
    installDenialExtraKeyHook(transport);
  }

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
  afterHandle();
}
