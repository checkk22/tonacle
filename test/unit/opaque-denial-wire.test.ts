import { describe, expect, it } from "vitest";
import { OPAQUE_PERMISSION_DENIED } from "../../harness/lib/contract.js";
import {
  assertOpaquePermissionDenied,
  requireExactOpaqueWireError,
} from "../../harness/lib/mcp.js";

const opaqueError = {
  code: OPAQUE_PERMISSION_DENIED.code,
  message: OPAQUE_PERMISSION_DENIED.message,
  data: { code: OPAQUE_PERMISSION_DENIED.data.code },
};

function wire(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    error: opaqueError,
    ...extra,
  });
}

describe("opaque denial wire root keys", () => {
  it("accepts exactly {jsonrpc, id, error}", () => {
    const body = wire();
    expect(requireExactOpaqueWireError(body)).toEqual(opaqueError);
    expect(() => assertOpaquePermissionDenied(undefined, body)).not.toThrow();
  });

  it("rejects an extra root key", () => {
    const body = wire({ detail: "CANARY_SECRET" });
    expect(() => requireExactOpaqueWireError(body)).toThrow(
      /root keys must be exactly \{jsonrpc,id,error\}/,
    );
    expect(() => assertOpaquePermissionDenied(undefined, body)).toThrow(
      /root keys must be exactly \{jsonrpc,id,error\}/,
    );
  });

  it("rejects a missing root key", () => {
    const body = JSON.stringify({ jsonrpc: "2.0", error: opaqueError });
    expect(() => requireExactOpaqueWireError(body)).toThrow(
      /root keys must be exactly \{jsonrpc,id,error\}/,
    );
  });
});
