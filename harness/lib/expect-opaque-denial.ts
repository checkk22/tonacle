import {
  assertOpaquePermissionDenied,
  type McpCapturedCall,
} from "./mcp.js";

export type { McpCapturedCall };

/**
 * Unique denial assertion for harness scenarios.
 * Success, malformed payloads, empty bodies, and `isError` tool results are
 * not denials — only `call.ok === false` plus the frozen opaque envelope.
 */
export function expectOpaqueDenial(
  call: McpCapturedCall,
): asserts call is Extract<McpCapturedCall, { ok: false }> & {
  rawHttpBody: string;
} {
  if (call.ok) {
    throw new Error(
      `Opaque denial expected: call.ok === false; got success ${call.raw}`,
    );
  }
  assertOpaquePermissionDenied(call.error, call.rawHttpBody);
  if (call.rawHttpBody === undefined) {
    throw new Error(
      "Opaque denial requires captured raw JSON-RPC error body",
    );
  }
}

export function assertCallOk(
  call: McpCapturedCall,
): asserts call is Extract<McpCapturedCall, { ok: true }> {
  if (!call.ok) {
    throw new Error(`MCP call expected success; got denial ${call.raw}`);
  }
}
