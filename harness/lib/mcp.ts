import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  MCP_SDK_CLIENT_ERROR_PREFIX,
  OPAQUE_PERMISSION_DENIED,
} from "./contract.js";
import { tryParseJson } from "./outcome.js";

export type McpSession = {
  client: Client;
  close: () => Promise<void>;
  captured: string[];
  /** Full raw HTTP/SSE response bodies (canary scan covers the entire body). */
  rawResponseBodies: string[];
  /** Raw JSON-RPC message texts (from JSON or SSE `data:` lines) that contain `error`. */
  rawJsonRpcErrorBodies: string[];
};

const OPAQUE_ERROR_KEYS = ["code", "data", "message"] as const;
const OPAQUE_DATA_KEYS = ["code"] as const;
const OPAQUE_ROOT_KEYS = ["error", "id", "jsonrpc"] as const;

/** Strict SSE `id:` : non-empty, no spaces (WHATWG / MCP streamable subset). */
const SSE_ID_LINE = /^id:[^\s]+$/;

/**
 * Accept only `event: message`, `data:`, empty lines, and optional strict `id:`.
 * Rejects comment frames, retry:, event: other than message, etc.
 */
export function assertAllowedSseFrames(bodyText: string): void {
  const contentTypeHint = bodyText.includes("data:") || bodyText.includes("event:");
  if (!contentTypeHint && !bodyText.includes("\n")) {
    // Plain JSON response body — not SSE.
    return;
  }
  // Plain JSON object/array is fine.
  const trimmed = bodyText.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = tryParseJson(trimmed);
    if (parsed.ok) return;
  }
  for (const line of bodyText.split(/\r?\n/)) {
    if (line === "") continue;
    if (line.startsWith("data:")) continue;
    if (line === "event: message") continue;
    if (SSE_ID_LINE.test(line)) continue;
    throw new Error(`disallowed SSE frame line: ${JSON.stringify(line)}`);
  }
}

/** Extract JSON-RPC messages that carry an `error` from a plain JSON or SSE body. */
export function extractJsonRpcErrorMessages(bodyText: string): string[] {
  const out: string[] = [];
  const tryPush = (raw: string) => {
    const parsed = tryParseJson(raw);
    if (
      parsed.ok &&
      parsed.value &&
      typeof parsed.value === "object" &&
      !Array.isArray(parsed.value) &&
      "error" in parsed.value &&
      (parsed.value as { error?: unknown }).error
    ) {
      out.push(raw.trim());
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
  const rawResponseBodies: string[] = [];
  const rawJsonRpcErrorBodies: string[] = [];
  const url = new URL("/mcp", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);

  const capturingFetch: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    const clone = res.clone();
    const text = await clone.text();
    // Canaries are searched in the entire raw body, not only data: lines.
    rawResponseBodies.push(text);
    assertAllowedSseFrames(text);
    for (const msg of extractJsonRpcErrorMessages(text)) {
      rawJsonRpcErrorBodies.push(msg);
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
    rawResponseBodies,
    rawJsonRpcErrorBodies,
    close: async () => {
      await client.close();
    },
  };
}

function exactKeys(obj: object, expected: readonly string[]): boolean {
  const keys = Object.keys(obj).sort();
  return (
    keys.length === expected.length &&
    keys.every((k, i) => k === expected[i])
  );
}

/**
 * Parse and validate the wire JSON-RPC `error` object.
 * No prefix stripping — keys and values must match the frozen opaque denial.
 */
export function requireExactOpaqueWireError(rawHttpBody: string): {
  code: number;
  message: string;
  data: { code: string };
} {
  const parsedUnknown = JSON.parse(rawHttpBody) as unknown;
  if (
    !parsedUnknown ||
    typeof parsedUnknown !== "object" ||
    Array.isArray(parsedUnknown)
  ) {
    throw new Error(`raw HTTP/SSE body is not a JSON-RPC object: ${rawHttpBody}`);
  }
  if (!exactKeys(parsedUnknown, OPAQUE_ROOT_KEYS)) {
    throw new Error(
      `Opaque denial mismatch (raw HTTP/SSE): root keys must be exactly {jsonrpc,id,error}; got ${JSON.stringify(Object.keys(parsedUnknown).sort())}`,
    );
  }
  const parsed = parsedUnknown as { jsonrpc?: unknown; error?: unknown };
  if (parsed.jsonrpc !== "2.0") {
    throw new Error(
      `Opaque denial mismatch (raw HTTP/SSE): jsonrpc must be "2.0"; got ${JSON.stringify(parsed.jsonrpc)}`,
    );
  }
  const err = parsed.error;
  if (!err || typeof err !== "object" || Array.isArray(err)) {
    throw new Error(`raw HTTP/SSE body missing error object: ${rawHttpBody}`);
  }
  if (!exactKeys(err, OPAQUE_ERROR_KEYS)) {
    throw new Error(
      `Opaque denial mismatch (raw HTTP/SSE): error keys must be exactly {code,message,data}; got ${JSON.stringify(Object.keys(err).sort())}`,
    );
  }
  const record = err as Record<string, unknown>;
  const data = record["data"];
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(
      `Opaque denial mismatch (raw HTTP/SSE): data must be an object; got ${JSON.stringify(data)}`,
    );
  }
  if (!exactKeys(data, OPAQUE_DATA_KEYS)) {
    throw new Error(
      `Opaque denial mismatch (raw HTTP/SSE): data keys must be exactly {code}; got ${JSON.stringify(Object.keys(data).sort())}`,
    );
  }
  const wire = {
    code: record["code"],
    message: record["message"],
    data: { code: (data as Record<string, unknown>)["code"] },
  };
  const expected = {
    code: OPAQUE_PERMISSION_DENIED.code,
    message: OPAQUE_PERMISSION_DENIED.message,
    data: { code: OPAQUE_PERMISSION_DENIED.data.code },
  };
  if (JSON.stringify(wire) !== JSON.stringify(expected)) {
    throw new Error(
      `Opaque denial mismatch (raw HTTP/SSE): expected ${JSON.stringify(expected)}; got ${JSON.stringify(wire)}`,
    );
  }
  return wire as { code: number; message: string; data: { code: string } };
}

/**
 * Client-SDK message only: strip the literal `MCP error -32000: ` prefix at most once.
 */
export function stripClientSdkOpaquePrefix(message: string): string {
  if (message.startsWith(MCP_SDK_CLIENT_ERROR_PREFIX)) {
    return message.slice(MCP_SDK_CLIENT_ERROR_PREFIX.length);
  }
  return message;
}

/**
 * Assert denial matches the frozen opaque envelope.
 * Raw HTTP/SSE is compared identically (no strip). SDK client errors may carry
 * a single literal `MCP error -32000: ` prefix.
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

  requireExactOpaqueWireError(rawHttpBody);

  if (error !== undefined) {
    const envelope = extractJsonRpcError(error);
    if (envelope.code !== OPAQUE_PERMISSION_DENIED.code) {
      throw new Error(
        `SDK error code mismatch: code=${envelope.code} expected=${OPAQUE_PERMISSION_DENIED.code}`,
      );
    }
    const bare = stripClientSdkOpaquePrefix(envelope.message);
    if (bare !== OPAQUE_PERMISSION_DENIED.message) {
      throw new Error(
        `SDK error after optional literal client prefix mismatch: message=${JSON.stringify(envelope.message)}`,
      );
    }
    if (envelope.data !== undefined) {
      if (
        typeof envelope.data !== "object" ||
        envelope.data === null ||
        Array.isArray(envelope.data) ||
        !exactKeys(envelope.data, OPAQUE_DATA_KEYS)
      ) {
        throw new Error(
          `SDK error data keys must be exactly {code}; got ${JSON.stringify(envelope.data)}`,
        );
      }
      const dataCode = (envelope.data as Record<string, unknown>)["code"];
      if (dataCode !== OPAQUE_PERMISSION_DENIED.data.code) {
        throw new Error(
          `SDK error data.code mismatch: ${JSON.stringify(dataCode)}`,
        );
      }
    }
  }
}

/** Canonical wire error JSON for zero-oracle comparisons (B3). */
export function rawOpaqueErrorCanonical(rawHttpBody: string): string {
  const wire = requireExactOpaqueWireError(rawHttpBody);
  return JSON.stringify(wire);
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

export async function listToolNames(session: McpSession): Promise<string[]> {
  const listed = await session.client.listTools();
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
