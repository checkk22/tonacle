import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  MCP_SDK_ERROR_PREFIX,
  OPAQUE_PERMISSION_DENIED,
} from "./contract.js";

export type McpSession = {
  client: Client;
  close: () => Promise<void>;
  captured: string[];
  /** Raw JSON-RPC message texts (from JSON or SSE `data:` lines) that contain `error`. */
  rawJsonRpcErrorBodies: string[];
};

/**
 * Strip SDK `MCP error <code>:` prefixes. The server-side McpError already stores a
 * prefixed `.message`, which is what goes on the wire; the client then wraps again —
 * so callers may see 0–2 prefixes. Strip until stable, then require exact equality.
 */
export function stripMcpSdkErrorPrefix(message: string): string {
  let out = message;
  for (let i = 0; i < 4; i += 1) {
    const next = out.replace(MCP_SDK_ERROR_PREFIX, "");
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Extract JSON-RPC messages that carry an `error` from a plain JSON or SSE body. */
export function extractJsonRpcErrorMessages(bodyText: string): string[] {
  const out: string[] = [];
  const tryPush = (raw: string) => {
    try {
      const parsed = JSON.parse(raw) as { error?: unknown };
      if (parsed && typeof parsed === "object" && parsed.error) {
        out.push(raw.trim());
      }
    } catch {
      // ignore
    }
  };

  tryPush(bodyText);
  for (const line of bodyText.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      tryPush(line.slice("data:".length).trim());
    }
  }
  return out;
}

export async function connectMcp(baseUrl: string, mcpToken: string): Promise<McpSession> {
  const captured: string[] = [];
  const rawJsonRpcErrorBodies: string[] = [];
  const url = new URL("/mcp", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);

  const capturingFetch: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    const clone = res.clone();
    try {
      const text = await clone.text();
      for (const msg of extractJsonRpcErrorMessages(text)) {
        rawJsonRpcErrorBodies.push(msg);
      }
    } catch {
      // ignore
    }
    return res;
  };

  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: {
        authorization: `Bearer ${mcpToken}`,
      },
    },
    fetch: capturingFetch,
  });

  const client = new Client({ name: "tonacle-harness", version: "0.0.0" });
  await client.connect(transport);

  return {
    client,
    captured,
    rawJsonRpcErrorBodies,
    close: async () => {
      await client.close();
    },
  };
}

/**
 * Assert denial matches the frozen opaque envelope.
 * Requires a captured raw JSON-RPC error message (JSON or SSE data line).
 * SDK-prefixed messages are stripped once; equality is then strict.
 */
export function assertOpaquePermissionDenied(
  error: unknown,
  rawHttpBody?: string,
): void {
  if (!rawHttpBody) {
    throw new Error(
      `Opaque denial requires captured raw JSON-RPC error body; SDK error was: ${JSON.stringify(error)}`,
    );
  }

  const parsed = JSON.parse(rawHttpBody) as { error?: Record<string, unknown> };
  const err = parsed.error;
  if (!err || typeof err !== "object") {
    throw new Error(`raw HTTP/SSE body missing error object: ${rawHttpBody}`);
  }

  const message = stripMcpSdkErrorPrefix(String(err["message"] ?? ""));
  // Strict equality after SDK prefix strip — no suffix / includes fallback.
  const normalized = JSON.stringify({
    code: err["code"],
    message,
    data: err["data"],
  });
  const expected = JSON.stringify(OPAQUE_PERMISSION_DENIED);
  if (normalized !== expected) {
    throw new Error(
      `Opaque denial mismatch (raw HTTP/SSE).\nexpected: ${expected}\nactual:   ${normalized}`,
    );
  }

  // Also ensure the thrown SDK error, if present, strips to the same message.
  if (error !== undefined) {
    const envelope = extractJsonRpcError(error);
    const bare = stripMcpSdkErrorPrefix(envelope.message);
    if (bare !== OPAQUE_PERMISSION_DENIED.message || envelope.code !== OPAQUE_PERMISSION_DENIED.code) {
      throw new Error(
        `SDK error after strip mismatch: code=${envelope.code} message=${JSON.stringify(bare)}`,
      );
    }
  }
}

export function rawOpaqueErrorCanonical(rawHttpBody: string): string {
  const parsed = JSON.parse(rawHttpBody) as { error: Record<string, unknown> };
  const message = stripMcpSdkErrorPrefix(String(parsed.error["message"] ?? ""));
  return JSON.stringify({
    code: parsed.error["code"],
    message,
    data: parsed.error["data"],
  });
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

export type McpCapturedCall =
  | { ok: true; result: unknown; raw: string }
  | { ok: false; error: unknown; raw: string; rawHttpBody?: string };

export async function callToolCaptured(
  session: McpSession,
  name: string,
  args: Record<string, unknown>,
): Promise<McpCapturedCall> {
  const before = session.rawJsonRpcErrorBodies.length;
  try {
    const result = await session.client.callTool({ name, arguments: args });
    const raw = JSON.stringify(result);
    session.captured.push(raw);
    return { ok: true, result, raw };
  } catch (error) {
    const raw = JSON.stringify(error, Object.getOwnPropertyNames(error as object));
    session.captured.push(raw);
    const rawHttpBody =
      session.rawJsonRpcErrorBodies.length > before
        ? session.rawJsonRpcErrorBodies[session.rawJsonRpcErrorBodies.length - 1]
        : undefined;
    return rawHttpBody !== undefined
      ? { ok: false, error, raw, rawHttpBody }
      : { ok: false, error, raw };
  }
}
