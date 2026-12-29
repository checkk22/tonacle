import {
  permissionDenied,
  toWireDenial,
} from "../contracts/denial.js";

/**
 * Wire-clean opaque denial for MCP handlers.
 * Must NOT use McpError (it prefixes `MCP error -32000: ` on the wire).
 * Protocol maps Error.code / Error.data / Error.message onto JSON-RPC error.
 */
export function opaqueDenialError(): Error {
  const wire = toWireDenial(permissionDenied());
  const err = new Error(wire.message);
  (err as Error & { code: number; data: unknown }).code = wire.code;
  (err as Error & { code: number; data: unknown }).data = { ...wire.data };
  return err;
}
