import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { OPAQUE_PERMISSION_DENIED } from "./contract.js";

export type McpSession = {
  client: Client;
  close: () => Promise<void>;
  captured: string[];
};

/**
 * Real official MCP SDK client (no mocks) over Streamable HTTP.
 */
export async function connectMcp(baseUrl: string, mcpToken: string): Promise<McpSession> {
  const captured: string[] = [];
  const url = new URL("/mcp", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: {
        authorization: `Bearer ${mcpToken}`,
      },
    },
  });

  const client = new Client({ name: "tonacle-harness", version: "0.0.0" });
  await client.connect(transport);

  return {
    client,
    captured,
    close: async () => {
      await client.close();
    },
  };
}

export function assertOpaquePermissionDenied(error: unknown): void {
  const envelope = extractJsonRpcError(error);
  const expected = JSON.stringify(OPAQUE_PERMISSION_DENIED);
  const actual = JSON.stringify({
    code: envelope.code,
    message: envelope.message,
    data: envelope.data,
  });
  if (actual !== expected) {
    throw new Error(
      `Opaque denial mismatch.\nexpected: ${expected}\nactual:   ${actual}`,
    );
  }
}

export function extractJsonRpcError(error: unknown): {
  code: number;
  message: string;
  data: unknown;
} {
  if (typeof error !== "object" || error === null) {
    throw new Error(`Expected JSON-RPC error object, got ${typeof error}`);
  }
  const e = error as Record<string, unknown>;
  // SDK may wrap as { code, message, data } or nest under error
  if ("code" in e && "message" in e) {
    return {
      code: e["code"] as number,
      message: String(e["message"]),
      data: e["data"],
    };
  }
  if ("error" in e && typeof e["error"] === "object" && e["error"] !== null) {
    return extractJsonRpcError(e["error"]);
  }
  throw new Error(`Unrecognized error shape: ${JSON.stringify(error)}`);
}

export async function listToolNames(client: Client): Promise<string[]> {
  const listed = await client.listTools();
  return listed.tools.map((t) => t.name);
}

export async function callToolCaptured(
  session: McpSession,
  name: string,
  args: Record<string, unknown>,
): Promise<{ ok: true; result: unknown; raw: string } | { ok: false; error: unknown; raw: string }> {
  try {
    const result = await session.client.callTool({ name, arguments: args });
    const raw = JSON.stringify(result);
    session.captured.push(raw);
    return { ok: true, result, raw };
  } catch (error) {
    const raw = JSON.stringify(error, Object.getOwnPropertyNames(error as object));
    session.captured.push(raw);
    return { ok: false, error, raw };
  }
}
