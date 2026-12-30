import { request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { tryParseJson } from "./outcome.js";

export type AuthorityProbe = {
  status: number;
  bodyText: string;
  json: unknown;
};

export type AuthorityPostOpts = {
  /** When omitted / null, Host is not sent (HTTP/1.0 raw — Node 1.1 would 400). */
  hostHeader?: string | null;
  origin?: string;
  authorization?: string;
  body?: string;
};

function parseHttpResponse(raw: string): AuthorityProbe {
  const split = raw.indexOf("\r\n\r\n");
  const head = split >= 0 ? raw.slice(0, split) : raw;
  const bodyText = split >= 0 ? raw.slice(split + 4) : "";
  const statusLine = head.split("\r\n")[0] ?? "";
  const m = /^HTTP\/\d+\.\d+ (\d+)/.exec(statusLine);
  const status = m ? Number(m[1]) : 0;
  const parsed = tryParseJson(bodyText);
  return {
    status,
    bodyText,
    json: parsed.ok ? parsed.value : null,
  };
}

/** HTTP/1.0 POST without a Host header (reaches the app; HTTP/1.1 would be 400 by Node). */
async function postWithoutHost(
  listenPort: number,
  path: string,
  opts: { origin?: string; authorization?: string; body: string },
): Promise<AuthorityProbe> {
  const lines = [
    `POST ${path} HTTP/1.0`,
    "content-type: application/json",
    "accept: application/json, text/event-stream",
    `content-length: ${Buffer.byteLength(opts.body)}`,
  ];
  if (opts.origin !== undefined) lines.push(`origin: ${opts.origin}`);
  if (opts.authorization !== undefined) lines.push(`authorization: ${opts.authorization}`);
  const payload = `${lines.join("\r\n")}\r\n\r\n${opts.body}`;
  return new Promise((resolve, reject) => {
    const sock = netConnect({ host: "127.0.0.1", port: listenPort }, () => {
      sock.write(payload);
    });
    const chunks: Buffer[] = [];
    sock.on("data", (c: Buffer) => chunks.push(c));
    sock.on("end", () => resolve(parseHttpResponse(Buffer.concat(chunks).toString("utf8"))));
    sock.on("error", reject);
  });
}

/**
 * POST with an explicit Host (and optional Origin). Uses `node:http` because
 * Fetch forbids overriding/omitting the Host header (DNS-rebinding probes).
 */
export async function postWithAuthority(
  listenPort: number,
  path: string,
  opts: AuthorityPostOpts,
): Promise<AuthorityProbe> {
  const body = opts.body ?? "{}";
  const omitHost = opts.hostHeader === undefined || opts.hostHeader === null;
  if (omitHost) {
    const rawOpts: { origin?: string; authorization?: string; body: string } = { body };
    if (opts.origin !== undefined) rawOpts.origin = opts.origin;
    if (opts.authorization !== undefined) rawOpts.authorization = opts.authorization;
    return postWithoutHost(listenPort, path, rawOpts);
  }

  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "content-length": String(Buffer.byteLength(body)),
      host: opts.hostHeader as string,
    };
    if (opts.origin !== undefined) headers["origin"] = opts.origin;
    if (opts.authorization !== undefined) headers["authorization"] = opts.authorization;

    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: listenPort,
        path,
        method: "POST",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const bodyText = Buffer.concat(chunks).toString("utf8");
          const parsed = tryParseJson(bodyText);
          resolve({
            status: res.statusCode ?? 0,
            bodyText,
            json: parsed.ok ? parsed.value : null,
          });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** Closed DNS-rebinding denial table for `/mcp` (product + Docker published port). */
export const MCP_AUTHORITY_DENIALS = [
  { id: "host-absent", hostHeader: null as string | null, origin: undefined as string | undefined },
  { id: "host-evil", hostHeader: "evil.test", origin: undefined },
  { id: "host-localhost-wrong-port", hostHeader: "WRONG_PORT", origin: undefined },
  { id: "origin-null", hostHeader: "GOOD", origin: "null" },
  { id: "origin-https", hostHeader: "GOOD", origin: "ORIGIN_HTTPS" },
  { id: "origin-localhost-wrong-port", hostHeader: "GOOD", origin: "ORIGIN_HTTP_WRONG_PORT" },
  { id: "origin-evil", hostHeader: "GOOD", origin: "http://evil.test" },
] as const;

export function resolveAuthorityCase(
  port: number,
  row: (typeof MCP_AUTHORITY_DENIALS)[number],
): { hostHeader: string | null; origin?: string } {
  const good = `127.0.0.1:${port}`;
  let hostHeader: string | null = row.hostHeader;
  if (row.hostHeader === "GOOD") hostHeader = good;
  if (row.hostHeader === "WRONG_PORT") hostHeader = `localhost:${port + 1}`;
  if (row.origin === undefined) return { hostHeader };
  let origin = row.origin;
  if (row.origin === "ORIGIN_HTTPS") origin = `https://localhost:${port}`;
  if (row.origin === "ORIGIN_HTTP_WRONG_PORT") origin = `http://localhost:${port + 1}`;
  return { hostHeader, origin };
}

const FORBIDDEN_BODY = { error: { code: "FORBIDDEN" } };

/**
 * Assert the closed `/mcp` Host/Origin denial table, then one accepted MCP call.
 * Used by harness H1 (native binary) and docker-smoke (published port).
 */
export async function assertMcpAuthorityTable(
  listenPort: number,
  opts: {
    mcpToken: string;
    assertEqual: (actual: unknown, expected: unknown, label: string) => void;
  },
): Promise<void> {
  const mcpBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  const auth = `Bearer ${opts.mcpToken}`;
  // Detecting assertion first — mutant accept-any-host must die here (not on host-absent).
  const evil = await postWithAuthority(listenPort, "/mcp", {
    hostHeader: "evil.test",
    authorization: auth,
    body: mcpBody,
  });
  opts.assertEqual(evil.status, 403, "Host evil.test must be 403");
  opts.assertEqual(
    JSON.stringify(evil.json),
    JSON.stringify(FORBIDDEN_BODY),
    "Host evil.test body",
  );

  for (let i = 0; i < MCP_AUTHORITY_DENIALS.length; i++) {
    const row = MCP_AUTHORITY_DENIALS[i]!;
    const resolved = resolveAuthorityCase(listenPort, row);
    const probeOpts: AuthorityPostOpts = {
      hostHeader: resolved.hostHeader,
      authorization: auth,
      body: mcpBody,
    };
    if (resolved.origin !== undefined) probeOpts.origin = resolved.origin;
    const probe = await postWithAuthority(listenPort, "/mcp", probeOpts);
    opts.assertEqual(probe.status, 403, `${row.id} must be 403`);
    opts.assertEqual(
      JSON.stringify(probe.json),
      JSON.stringify(FORBIDDEN_BODY),
      `${row.id} body`,
    );
  }

  const goodHost = `127.0.0.1:${listenPort}`;
  const forbiddenJson = JSON.stringify(FORBIDDEN_BODY);
  const acceptedAbsent = await postWithAuthority(listenPort, "/mcp", {
    hostHeader: goodHost,
    authorization: auth,
    body: mcpBody,
  });
  // Gate passed: not the Host/Origin 403 envelope (fixture may 400 before MCP init).
  opts.assertEqual(
    acceptedAbsent.status === 403 && JSON.stringify(acceptedAbsent.json) === forbiddenJson,
    false,
    "good Host, Origin absent must be accepted",
  );

  const acceptedExact = await postWithAuthority(listenPort, "/mcp", {
    hostHeader: goodHost,
    origin: `http://${goodHost}`,
    authorization: auth,
    body: mcpBody,
  });
  opts.assertEqual(
    acceptedExact.status === 403 && JSON.stringify(acceptedExact.json) === forbiddenJson,
    false,
    "good Host, Origin exact must be accepted",
  );
}
