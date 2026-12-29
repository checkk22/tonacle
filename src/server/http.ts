import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { handleIngestHttp } from "../ingest/service.js";
import type { Vault } from "../vault.js";
import { assertLoopbackHost, isLoopbackHostname } from "./loopback.js";
import { createMcpHandler } from "./mcp-gateway.js";

const MAX_BODY_BYTES = 64 * 1024;

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBodyBounded(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const buf = c as Buffer;
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("request body too large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function hostHostname(hostHeader: string): string {
  if (hostHeader.startsWith("[")) {
    const end = hostHeader.indexOf("]");
    if (end !== -1) return hostHeader.slice(1, end);
  }
  const colon = hostHeader.lastIndexOf(":");
  if (colon !== -1 && hostHeader.indexOf(":") === colon) {
    return hostHeader.slice(0, colon);
  }
  return hostHeader;
}

function checkHostOrigin(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (!host) return false;
  if (!isLoopbackHostname(hostHostname(host))) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      const u = new URL(origin);
      if (!isLoopbackHostname(u.hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return undefined;
  return h.slice("Bearer ".length).trim();
}

export async function startHttpServer(opts: {
  vault: Vault;
  host: string;
  port: number;
  readyFile: string;
}): Promise<{ close: () => Promise<void> }> {
  assertLoopbackHost(opts.host);

  let boundPort = opts.port;
  const mcpRef: {
    handle?: (
      req: IncomingMessage,
      res: ServerResponse,
      body: unknown,
    ) => Promise<void>;
  } = {};

  const server = createServer((req, res) => {
    const run = async () => {
      if (!checkHostOrigin(req)) {
        writeJson(res, 403, { error: { code: "FORBIDDEN" } });
        return;
      }
      const url = req.url ?? "/";
      if (req.method === "POST" && url.startsWith("/ingest")) {
        let raw: string;
        try {
          raw = await readBodyBounded(req);
        } catch {
          writeJson(res, 413, { error: { code: "PAYLOAD_TOO_LARGE" } });
          return;
        }
        const out = await handleIngestHttp({
          rawBody: raw,
          bearer: bearer(req),
          tokens: opts.vault.tokens,
          ingest: opts.vault.ingest,
          audit: opts.vault.audit,
        });
        writeJson(res, out.status, out.body);
        return;
      }
      if (url.startsWith("/mcp")) {
        if (req.method === "GET") {
          res.writeHead(405).end();
          return;
        }
        let raw: string;
        try {
          raw = await readBodyBounded(req);
        } catch {
          writeJson(res, 413, { error: { code: "PAYLOAD_TOO_LARGE" } });
          return;
        }
        let body: unknown = undefined;
        if (raw.length > 0) body = JSON.parse(raw) as unknown;
        if (!mcpRef.handle) {
          writeJson(res, 503, { error: { code: "NOT_READY" } });
          return;
        }
        await mcpRef.handle(req, res, body);
        return;
      }
      writeJson(res, 404, { error: { code: "NOT_FOUND" } });
    };
    run().then(
      () => undefined,
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          writeJson(res, 500, { error: { code: "INTERNAL", message: "error" } });
        } else {
          res.end();
        }
        process.stderr.write(`request error: ${msg}\n`);
      },
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(opts.port, opts.host, () => resolve());
    server.on("error", reject);
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("failed to bind http server");
  }
  boundPort = addr.port;
  mcpRef.handle = createMcpHandler(opts.vault, boundPort);

  const baseUrl = `http://${opts.host}:${boundPort}`;
  mkdirSync(path.dirname(opts.readyFile), { recursive: true });
  writeFileSync(
    opts.readyFile,
    `${JSON.stringify({ port: boundPort, baseUrl })}\n`,
  );

  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
