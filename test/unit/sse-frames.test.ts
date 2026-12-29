import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CANARY_SECRET } from "../../harness/lib/contract.js";
import { assertRawMcpBodiesClean } from "../../harness/lib/session.js";
import {
  assertAllowedSseFraming,
  callToolCaptured,
  connectMcp,
} from "../../harness/lib/mcp.js";

type Rpc = { id?: number; method: string; params?: { protocolVersion?: string } };

let stop: (() => void) | undefined;
afterEach(() => stop?.());

/** Minimal SSE MCP endpoint; `extra` is prepended to the tools/call response. */
async function sseServer(extra: string, name = "fake"): Promise<string> {
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const rpc = JSON.parse(raw) as Rpc;
      if (rpc.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const init = rpc.method === "initialize";
      const body = {
        jsonrpc: "2.0",
        id: rpc.id,
        result: init
          ? {
              protocolVersion: rpc.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name, version: "0" },
            }
          : { content: [] },
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`${init ? "" : extra}event: message\ndata: ${JSON.stringify(body)}\n\n`);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  stop = () => {
    server.closeAllConnections();
    server.close();
  };
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("raw SSE inspection in the harness", () => {
  it("accepts only event: message, data: and empty lines", () => {
    expect(() => assertAllowedSseFraming("event: message\r\ndata: {}\n\n")).not.toThrow();
    for (const line of [": comment", "event: other", "retry: 10", "id: 1", "junk", " "]) {
      expect(() => assertAllowedSseFraming(`${line}\ndata: {}\n\n`)).toThrow(/disallowed SSE line/);
    }
  });

  it("fails a real MCP call whose SSE body has a foreign line", async () => {
    const mcp = await connectMcp(await sseServer(`: ${CANARY_SECRET}\n`), "t");
    expect(mcp.rawResponseBodies.join("")).not.toContain(CANARY_SECRET);
    await expect(callToolCaptured(mcp, "x", {})).rejects.toThrow(/disallowed SSE line/);
    expect(mcp.rawResponseBodies.join("")).toContain(`: ${CANARY_SECRET}`);
    await expect(mcp.close()).rejects.toThrow(/disallowed SSE line/);
  });

  it("scans complete raw bodies that the SDK result does not expose", async () => {
    // The initialize response never reaches `captured`; only the raw body has it.
    const base = await sseServer("", CANARY_SECRET);
    const session = { tokens: [], rawMcpBodies: [] as string[] };
    const mcp = await connectMcp(base, "t", session.rawMcpBodies);
    const call = await callToolCaptured(mcp, "x", {});
    expect(call.ok).toBe(true);
    expect(mcp.captured.join("")).not.toContain(CANARY_SECRET);
    await mcp.close();
    expect(() => assertRawMcpBodiesClean(session)).toThrow(
      "Canary leak detected: CANARY_SECRET in mcp.raw",
    );
  });
});
