import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { denialReply, handleMcp, type GatewayReply } from "./gateway.js";
import type { Vault } from "./vault.js";

export const MAX_BODY_BYTES = 64 * 1024;

const httpError = (status: number, code: string): GatewayReply => ({
  status,
  body: { error: { code } },
});

const LOOPBACK_BINDS = new Set(["127.0.0.1", "::1"]);
/** All-interfaces binds — only with an explicit `--public-port` (container publish). */
const CONTAINER_BINDS = new Set(["0.0.0.0", "::"]);

export function isLoopbackBind(bind: string): boolean {
  return LOOPBACK_BINDS.has(bind);
}

export function isContainerBind(bind: string): boolean {
  return CONTAINER_BINDS.has(bind);
}

/** @deprecated Prefer {@link assertHttpBind}; kept for call sites that only need loopback. */
export function assertLoopback(host: string): void {
  if (!isLoopbackBind(host)) {
    throw new Error("--http-bind must be a loopback address (127.0.0.1 or ::1)");
  }
}

export type HttpBindConfig = {
  /** Address passed to `server.listen`. */
  readonly bind: string;
  /** Port passed to `server.listen` (`0` = ephemeral). */
  readonly listenPort: number;
  /**
   * Port used in the Host/Origin allowlist (`127.0.0.1:<publicPort>` /
   * `localhost:<publicPort>`). Required when `bind` is `0.0.0.0` or `::`.
   * Defaults to the actual listen port when binding loopback.
   */
  readonly publicPort?: number;
};

/**
 * Non-loopback bind is refused unless it is an explicit all-interfaces address
 * and `publicPort` is set (published host port). No wildcards.
 */
export function assertHttpBind(cfg: HttpBindConfig): void {
  if (isLoopbackBind(cfg.bind)) {
    if (cfg.publicPort !== undefined) {
      integerPort(cfg.publicPort, "public-port");
    }
    return;
  }
  if (!isContainerBind(cfg.bind)) {
    throw new Error("--http-bind must be 127.0.0.1, ::1, or (with --public-port) 0.0.0.0 or ::");
  }
  if (cfg.publicPort === undefined) {
    throw new Error("--public-port is required when --http-bind is 0.0.0.0 or ::");
  }
  integerPort(cfg.publicPort, "public-port");
}

export function containerBindWarning(bind: string, publicPort: number): string {
  return `warning: --http-bind ${bind} with --public-port ${publicPort}; publish only on 127.0.0.1 on the host\n`;
}

function integerPort(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`invalid --${name}`);
  }
  return value;
}

/** Exact allowlist — never wildcards, never the container bind address. */
export function publicAuthorities(publicPort: number): readonly string[] {
  const p = integerPort(publicPort, "public-port");
  return [`127.0.0.1:${p}`, `localhost:${p}`];
}

export type StartServerOptions = {
  readonly publicPort?: number;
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
  bind: string,
  listenPort: number,
  opts: StartServerOptions = {},
) {
  const cfg: HttpBindConfig =
    opts.publicPort === undefined
      ? { bind, listenPort }
      : { bind, listenPort, publicPort: opts.publicPort };
  assertHttpBind(cfg);
  let authorities: readonly string[] = [];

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
  server.listen(listenPort, bind);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("bind failed");
  const authorityPort = cfg.publicPort ?? address.port;
  authorities = publicAuthorities(authorityPort);
  const publicHost = "127.0.0.1";
  const self = `${publicHost}:${authorityPort}`;

  return {
    port: address.port,
    publicPort: authorityPort,
    baseUrl: `http://${self}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
