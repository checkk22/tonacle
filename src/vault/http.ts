import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { denialReply, handleMcp, type GatewayReply } from "./gateway.js";
import type { Vault } from "./vault.js";

export const MAX_BODY_BYTES = 64 * 1024;

const httpError = (status: number, code: string): GatewayReply => ({
  status,
  body: { error: { code } },
});

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);
/** All-interfaces binds allowed only with `--listen-in-container`. */
const CONTAINER_BIND_HOSTS = new Set(["0.0.0.0", "::"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

export function isContainerBindHost(host: string): boolean {
  return CONTAINER_BIND_HOSTS.has(host);
}

export function assertLoopback(host: string): void {
  if (!isLoopbackHost(host)) {
    throw new Error("--http-host must be a loopback address (127.0.0.1 or ::1)");
  }
}

/**
 * Resolve the listen host. Non-loopback is refused unless `listenInContainer`
 * and the host is an explicit all-interfaces bind (`0.0.0.0` / `::`).
 */
export function assertHttpHost(host: string, listenInContainer: boolean): void {
  if (isLoopbackHost(host)) return;
  if (listenInContainer && isContainerBindHost(host)) return;
  throw new Error(
    listenInContainer
      ? "--http-host with --listen-in-container must be 0.0.0.0 or ::"
      : "--http-host must be a loopback address (127.0.0.1 or ::1)",
  );
}

export function containerListenWarning(host: string): string {
  return `warning: --listen-in-container binds ${host}; publish the port on 127.0.0.1 on the host only\n`;
}

export type StartServerOptions = {
  readonly listenInContainer?: boolean;
};

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function send(res: ServerResponse, { status, body, retryAfterSec }: GatewayReply): void {
  if (status === 413) res.setHeader("connection", "close");
  if (status === 405) res.setHeader("allow", "POST");
  if (retryAfterSec !== undefined) {
    res.setHeader("Retry-After", String(retryAfterSec));
  }
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export async function startServer(
  vault: Vault,
  host: string,
  port: number,
  opts: StartServerOptions = {},
) {
  const listenInContainer = opts.listenInContainer === true;
  assertHttpHost(host, listenInContainer);
  let authorities: string[] = [];

  const bearer = (req: IncomingMessage) =>
    /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";

  /** Every refusal of an identified token is audited once, whatever layer refused it. */
  async function handle(req: IncomingMessage): Promise<GatewayReply> {
    const reply = await route(req).catch(() =>
      req.url === "/mcp" ? denialReply(null) : httpError(500, "INTERNAL"),
    );
    const refused = reply.status >= 400 || (reply.body as { error?: unknown } | undefined)?.error !== undefined;
    // GET /mcp is the MCP client's routine probe for an optional event stream.
    const probe = req.method === "GET" && req.url === "/mcp" && reply.status === 405;
    if (refused && !reply.audited && !probe) {
      try {
        const token_id = vault.tokens.auditIdOf(bearer(req));
        if (token_id !== "unknown") {
          await vault.audit.append({ decision: "deny", token_id, ts: new Date().toISOString() });
        }
      } catch {
        // The request stays refused even if the audit log is unavailable.
      }
    }
    return reply;
  }

  async function route(req: IncomingMessage): Promise<GatewayReply> {
    const { host: authority, origin } = req.headers;
    if (!authority || !authorities.includes(authority.toLowerCase())) {
      return httpError(403, "FORBIDDEN");
    }
    if (origin !== undefined && !authorities.some((a) => origin === `http://${a}`)) {
      return httpError(403, "FORBIDDEN");
    }
    if (req.url !== "/ingest" && req.url !== "/mcp") return httpError(404, "NOT_FOUND");
    if (req.method !== "POST") return { status: 405, body: undefined };

    const body = await readBody(req);
    if (body === null) return httpError(413, "PAYLOAD_TOO_LARGE");
    const token = bearer(req);

    if (req.url === "/ingest") {
      const result = await vault.ingestEvent(token, body);
      if (result.ok) return { status: 200, body: { ok: true } };
      if (result.status === 409) {
        return {
          status: 409,
          body: { error: "CONFLICT", index: result.index, metric: result.metric },
          audited: true,
        };
      }
      if (result.status === 429) {
        return {
          ...httpError(429, "TOO_MANY_REQUESTS"),
          audited: true,
          retryAfterSec: result.retryAfterSec,
        };
      }
      return { ...httpError(403, "PERMISSION_DENIED"), audited: true };
    }
    const headers = new Headers();
    for (const name of ["accept", "content-type", "mcp-protocol-version"]) {
      const value = req.headers[name];
      if (typeof value === "string") headers.set(name, value);
    }
    return handleMcp(
      vault,
      token,
      new Request(`http://${authority}/mcp`, { method: "POST", headers, body }),
    );
  }

  const server = createServer({ requestTimeout: 10_000 }, (req, res) => {
    handle(req)
      .then((reply) => send(res, reply))
      .catch(() => res.destroy());
  });
  server.listen(port, host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("bind failed");
  // Container all-interfaces bind: clients reach the published loopback port.
  const publicHost = isContainerBindHost(host) ? "127.0.0.1" : host === "::1" ? "[::1]" : host;
  const self = `${publicHost}:${address.port}`;
  authorities = [self.toLowerCase(), `localhost:${address.port}`];
  if (publicHost === "127.0.0.1") {
    authorities.push(`[::1]:${address.port}`);
  }

  return {
    port: address.port,
    baseUrl: `http://${self}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
