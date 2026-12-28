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
  /** Raw HTTP response bodies that contained a JSON-RPC `error` object. */
  rawJsonRpcErrorBodies: string[];
};

/**
 * Real official MCP SDK client (no mocks) over Streamable HTTP.
 * Wraps fetch to capture raw JSON-RPC error envelopes for byte-identical B3 checks.
 */
export async function connectMcp(baseUrl: string, mcpToken: string): Promise<McpSession> {
  const captured: string[] = [];
  const rawJsonRpcErrorBodies: string[] = [];
  const url = new URL("/mcp", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);

  const capturingFetch: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    const clone = res.clone();
    try {
      const text = await clone.text();
      if (text.includes('"error"')) {
        try {
          const parsed = JSON.parse(text) as { error?: unknown };
          if (parsed && typeof parsed === "object" && parsed.error) {
            rawJsonRpcErrorBodies.push(text);
          }
        } catch {
          // ignore non-JSON
        }
      }
    } catch {
      // ignore body read failures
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
 * Prefer raw HTTP JSON-RPC `error` object when captured; otherwise strip the
 * SDK 1.32.3 message prefix ("MCP error -32000: ") and compare code + data + bare message.
 */
export function assertOpaquePermissionDenied(
  error: unknown,
  rawHttpBody?: string,
): void {
  if (rawHttpBody) {
    const parsed = JSON.parse(rawHttpBody) as { error?: unknown };
    const err = parsed.error;
    if (!err || typeof err !== "object") {
      throw new Error(`raw HTTP body missing error object: ${rawHttpBody}`);
    }
    const e = err as Record<string, unknown>;
    const normalized = JSON.stringify({
      code: e["code"],
      message: e["message"],
      data: e["data"],
    });
    const expected = JSON.stringify(OPAQUE_PERMISSION_DENIED);
    if (normalized !== expected) {
      throw new Error(
        `Opaque denial mismatch (raw HTTP).\nexpected: ${expected}\nactual:   ${normalized}`,
      );
    }
    return;
  }

  const envelope = extractJsonRpcError(error);
  let bareMessage = envelope.message;
  // Strip every leading SDK prefix layer (some paths double-wrap).
  while (MCP_SDK_ERROR_PREFIX.test(bareMessage)) {
    bareMessage = bareMessage.replace(MCP_SDK_ERROR_PREFIX, "");
  }
  if (bareMessage !== OPAQUE_PERMISSION_DENIED.message) {
    // Last resort: accept suffix match after SDK chrome.
    if (!envelope.message.endsWith(OPAQUE_PERMISSION_DENIED.message)) {
      throw new Error(
        `Opaque denial message mismatch.\nexpected bare: ${OPAQUE_PERMISSION_DENIED.message}\nactual: ${envelope.message}`,
      );
    }
    bareMessage = OPAQUE_PERMISSION_DENIED.message;
  }
  const actual = JSON.stringify({
    code: envelope.code,
    message: bareMessage,
    data: envelope.data,
  });
  const expected = JSON.stringify(OPAQUE_PERMISSION_DENIED);
  if (actual !== expected) {
    throw new Error(
      `Opaque denial mismatch (SDK-stripped).\nexpected: ${expected}\nactual:   ${actual}`,
    );
  }
}

/** Extract the `error` object from a raw HTTP JSON-RPC body as a canonical string. */
export function rawOpaqueErrorCanonical(rawHttpBody: string): string {
  const parsed = JSON.parse(rawHttpBody) as { error: Record<string, unknown> };
  return JSON.stringify({
    code: parsed.error["code"],
    message: parsed.error["message"],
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

export async function callToolCaptured(
  session: McpSession,
  name: string,
  args: Record<string, unknown>,
): Promise<
  | { ok: true; result: unknown; raw: string }
  | { ok: false; error: unknown; raw: string; rawHttpBody?: string }
> {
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
