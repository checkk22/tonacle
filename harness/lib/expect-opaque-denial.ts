import { expect } from "vitest";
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
  expect(
    call.ok,
    `Opaque denial expected: call.ok === false; got success ${call.raw}`,
  ).toBe(false);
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
