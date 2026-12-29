import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, type Result } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AuditDecision } from "../contracts/audit.js";
import { permissionDenied, toWireDenial } from "../contracts/denial.js";
import { CLOSED_DOMAINS } from "../contracts/domain.js";
import { freshRequestId, policyEvaluator, type Vault } from "./vault.js";

const toolName = (domain: string) => `${domain}_aggregate`;
const ArgsSchema = z.object({ metric: z.string().min(1) }).strict();

export type GatewayReply = { status: number; body: unknown };

export function denialReply(id: unknown, status = 200): GatewayReply {
  const safeId = typeof id === "string" || typeof id === "number" ? id : null;
  return {
    status,
    body: { jsonrpc: "2.0", id: safeId, error: toWireDenial(permissionDenied()) },
  };
}

async function dispatch(
  vault: Vault,
  rawToken: string,
  request: { method: string; params?: unknown },
): Promise<Result> {
  const now = new Date();
  const requestId = freshRequestId();
  const verified = await vault.tokens.verifyMcpToken(rawToken, now, requestId);
  const token_id = verified?.token.token_id ?? vault.tokens.auditIdOf(rawToken);
  const log = (decision: AuditDecision) =>
    vault.audit.append({ decision, token_id, ts: now.toISOString() });
  const deny = async (): Promise<never> => {
    await log("deny");
    throw new Error("denied");
  };

  if (request.method === "tools/list") {
    if (!verified) {
      if (token_id !== "unknown") await log("deny");
      return { tools: [] };
    }
    const policy = verified.token.policy;
    const domains = CLOSED_DOMAINS.filter(
      (domain) =>
        policyEvaluator.evaluate({
          policy,
          domain,
          kind: "metric",
          fieldPaths: ["value"],
          now,
        }).allow,
    );
    return {
      tools: domains.map((domain) => ({
        name: toolName(domain),
        description: `Aggregate statistics for one ${domain} metric`,
        inputSchema: {
          type: "object",
          properties: { metric: { type: "string" } },
          required: ["metric"],
          additionalProperties: false,
        },
      })),
    };
  }
  if (request.method !== "tools/call") return deny();

  let payload = null;
  try {
    const call = CallToolRequestSchema.safeParse(request);
    if (verified && call.success) {
      const domain = CLOSED_DOMAINS.find((d) => toolName(d) === call.data.params.name);
      const args = ArgsSchema.safeParse(call.data.params.arguments);
      if (domain && args.success) {
        payload = await vault.aggregate.aggregate({
          requestId,
          verified,
          db: vault.store.handle(domain),
          metric: args.data.metric,
          min_bucket_size: verified.token.policy.min_bucket_size,
        });
      }
    }
  } catch {
    payload = null;
  }
  if (!payload) return deny();
  // Data leaves only after the allow decision is durably recorded.
  await log("allow");
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

/** Stateless: one SDK server per HTTP request, bound to that request's token. */
export async function handleMcp(
  vault: Vault,
  rawToken: string,
  request: Request,
): Promise<GatewayReply> {
  let id: unknown = null;
  const server = new Server(
    { name: "tonacle", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  try {
    const message: unknown = await request.json();
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      return denialReply(null, 400);
    }
    id = (message as { id?: unknown }).id ?? null;
    server.fallbackRequestHandler = (req) => dispatch(vault, rawToken, req);
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    await server.connect(transport);
    const response = await transport.handleRequest(request, { parsedBody: message });
    if (response.status === 202) return { status: 202, body: undefined };
    const reply = (await response.json()) as { result?: unknown; error?: unknown };
    // Whatever the SDK produced, only a result or the opaque envelope goes out.
    if (response.status !== 200 || reply.error !== undefined || reply.result === undefined) {
      return denialReply(id, response.status);
    }
    return { status: 200, body: { jsonrpc: "2.0", id, result: reply.result } };
  } catch {
    return denialReply(id);
  } finally {
    await server.close();
  }
}
