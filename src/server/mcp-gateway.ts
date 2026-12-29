import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { nowIso } from "../audit/service.js";
import { newRequestId } from "../contracts/tokens.js";
import type { Vault } from "../vault.js";
import { opaqueDenialError } from "./opaque.js";
import { allowedHostHeaders, allowedOrigins } from "./loopback.js";

const HEALTH_TOOL = "health_aggregate";
const FINANCE_TOOL = "finance_aggregate";

type Session = {
  transport: StreamableHTTPServerTransport;
  server: Server;
  token: string | undefined;
};

function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return undefined;
  return h.slice("Bearer ".length).trim();
}

async function denyAndThrow(
  vault: Vault,
  tokenId: string,
): Promise<never> {
  await vault.audit.append({
    decision: "deny",
    token_id: tokenId,
    ts: nowIso(),
  });
  throw opaqueDenialError();
}

function wireHandlers(
  vault: Vault,
  server: Server,
  getToken: () => string | undefined,
): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const raw = getToken();
      if (!raw) {
        return { tools: [] };
      }
      const requestId = newRequestId(randomUUID());
      const verified = await vault.tokens.verifyMcpToken(
        raw,
        new Date(),
        requestId,
      );
      if (!verified) {
        return { tools: [] };
      }
      const tools = [];
      if (verified.token.policy.domains.includes("health")) {
        tools.push({
          name: HEALTH_TOOL,
          description: "aggregate-only health metrics",
          inputSchema: {
            type: "object",
            properties: {
              metric: { type: "string" },
              domain: { type: "string" },
              sql_hint: { type: "string" },
            },
          },
        });
      }
      return { tools };
    } catch {
      return { tools: [] };
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const name = request.params.name;
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      const raw = getToken();
      if (!raw) {
        return await denyAndThrow(vault, "unknown");
      }
      const requestId = newRequestId(randomUUID());
      const verified = await vault.tokens.verifyMcpToken(
        raw,
        new Date(),
        requestId,
      );
      if (!verified) {
        return await denyAndThrow(vault, "unknown");
      }

      if (typeof args["sql_hint"] === "string") {
        return await denyAndThrow(vault, verified.token.token_id);
      }

      if (name === FINANCE_TOOL || name !== HEALTH_TOOL) {
        return await denyAndThrow(vault, verified.token.token_id);
      }

      if (typeof args["domain"] === "string" && args["domain"] !== "health") {
        return await denyAndThrow(vault, verified.token.token_id);
      }

      const metric = args["metric"];
      if (typeof metric !== "string" || metric !== "heart_rate") {
        return await denyAndThrow(vault, verified.token.token_id);
      }

      const decision = vault.policy.evaluate({
        policy: verified.token.policy,
        domain: "health",
        kind: "metric",
        fieldPaths: ["value"],
        now: new Date(),
      });
      if (!decision.allow) {
        return await denyAndThrow(vault, verified.token.token_id);
      }

      const db = vault.domains.open("health");
      const payload = await vault.aggregate.aggregate({
        requestId,
        verified,
        db,
        metric,
        min_bucket_size: verified.token.policy.min_bucket_size,
      });
      if (!payload) {
        return await denyAndThrow(vault, verified.token.token_id);
      }

      // Audit BEFORE returning data; on failure nothing is returned.
      await vault.audit.append({
        decision: "allow",
        token_id: verified.token.token_id,
        ts: nowIso(),
      });

      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    } catch (err) {
      if (
        err instanceof Error &&
        (err as Error & { code?: unknown }).code === -32000
      ) {
        throw err;
      }
      // Any internal error on an MCP call → opaque denial.
      try {
        await vault.audit.append({
          decision: "deny",
          token_id: "unknown",
          ts: nowIso(),
        });
      } catch {
        // still deny
      }
      throw opaqueDenialError();
    }
  });
}

/**
 * MCP Streamable HTTP with JSON responses, Host/Origin checks, session affinity.
 */
export function createMcpHandler(vault: Vault, port: number) {
  const sessions = new Map<string, Session>();

  return async function handleMcpHttp(
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
  ): Promise<void> {
    const sessionHeader = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(sessionHeader)
      ? sessionHeader[0]
      : sessionHeader;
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

    if (!isInitializeRequest(body)) {
      res.writeHead(400).end("Bad Request: Server not initialized");
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      keepAliveMs: 0,
      enableDnsRebindingProtection: true,
      allowedHosts: allowedHostHeaders(port),
      allowedOrigins: allowedOrigins(port),
    });

    const server = new Server(
      { name: "tonacle", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );

    const session: Session = { transport, server, token };
    wireHandlers(vault, server, () => session.token);

    transport.onclose = () => {
      const id = transport.sessionId;
      if (id) sessions.delete(id);
    };

    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    if (transport.sessionId) {
      sessions.set(transport.sessionId, session);
    }
  };
}
