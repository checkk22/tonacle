import { describe, expect, it } from "vitest";
import { assertAllowedSseFrames } from "../../harness/lib/mcp.js";

describe("SSE frame allowlist (canary surface)", () => {
  it("accepts plain JSON bodies", () => {
    expect(() =>
      assertAllowedSseFrames(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { ok: true },
        }),
      ),
    ).not.toThrow();
  });

  it("accepts event: message, data:, empty lines, and strict id:", () => {
    const body = [
      "event: message",
      "id:evt-1",
      "data:{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}",
      "",
      "event: message",
      "data:{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-32000,\"message\":\"PERMISSION_DENIED\",\"data\":{\"code\":\"PERMISSION_DENIED\"}}}",
      "",
    ].join("\n");
    expect(() => assertAllowedSseFrames(body)).not.toThrow();
  });

  it("rejects comment keep-alive and foreign event types", () => {
    expect(() => assertAllowedSseFrames(": keep-alive\n\n")).toThrow(
      /disallowed SSE frame/,
    );
    expect(() =>
      assertAllowedSseFrames("event: ping\ndata: x\n\n"),
    ).toThrow(/disallowed SSE frame/);
  });

  it("rejects id: with whitespace (strict form only)", () => {
    expect(() => assertAllowedSseFrames("id: bad id\ndata: {}\n\n")).toThrow(
      /disallowed SSE frame/,
    );
  });

  it("full body (not only data:) is the canary scan surface — foreign lines are fatal", () => {
    const leaked = [
      "event: message",
      "data:{\"ok\":true}",
      "x-canary: CANARY_SECRET_7f3a9c2e1b84d056",
      "",
    ].join("\n");
    expect(() => assertAllowedSseFrames(leaked)).toThrow(/disallowed SSE frame/);
  });
});
