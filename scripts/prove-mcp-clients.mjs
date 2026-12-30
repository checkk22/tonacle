#!/usr/bin/env node
/**
 * Prove two MCP client shapes against a live Docker vault:
 *  1. Official SDK Streamable HTTP (Cursor-style URL + Authorization)
 *  2. mcp-remote stdio→HTTP bridge (Claude Desktop), driven by the official SDK over stdio
 *
 * Fail-closed: any mismatch exits non-zero. Pins mcp-remote via package-lock (no npx).
 *
 * Also records Host/Origin on the wire from mcp-remote via a loopback MITM:
 * Host is the URL authority (not rewritten); Origin is absent.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPOSE = ["compose", "-f", path.join(ROOT, "docker-compose.yml")];
const IMAGE = "tonacle:local";
const SERVICE = "tonacle";
const PORT = 8787;
const MCP_PATH = "/mcp";
const MCP_URL = `http://127.0.0.1:${PORT}${MCP_PATH}`;
const UID = "10001";
const CSV_HOST = path.join(ROOT, "examples/heart-rate-weeks.csv");
const MCP_REMOTE = path.join(ROOT, "node_modules/mcp-remote/dist/proxy.js");

const EXPECTED_WEEKS = [
  { count: 5, avg: 69.2, bucket: "2024-W45" },
  { count: 5, avg: 84, bucket: "2024-W46" },
  { count: 5, avg: 80, bucket: "2024-W47" },
];

const work = mkdtempSync(path.join(tmpdir(), "tonacle-prove-mcp-"));
const secretsDir = path.join(ROOT, "secrets");
const keyFile = path.join(secretsDir, "master.key");
const MASTER_KEY = `prove-${Date.now()}-${Math.random().toString(16).slice(2)}-${"y".repeat(24)}`;

const transcript = [];
let failed = false;
let ownedKey = false;

function log(msg) {
  process.stdout.write(`[prove-mcp] ${msg}\n`);
}

function fail(msg) {
  failed = true;
  log(`FAIL: ${msg}`);
}

function note(label, value) {
  const entry = { label, value };
  transcript.push(entry);
  const s = typeof value === "string" ? value : JSON.stringify(value);
  const short = s.length > 360 ? `${s.slice(0, 360)}…` : s;
  log(`TX ${label}: ${short}`);
}

function sh(args, opts = {}) {
  const r = spawnSync(args[0], args.slice(1), {
    encoding: "utf8",
    cwd: ROOT,
    ...opts,
  });
  if (opts.allowFail) return r;
  if (r.status !== 0) {
    throw new Error(
      `${args.join(" ")} exited ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`,
    );
  }
  return r;
}

function docker(args, opts = {}) {
  return sh(["docker", ...args], opts);
}

function compose(args, opts = {}) {
  return docker([...COMPOSE, ...args], opts);
}

function admin(argv) {
  return compose([
    "exec",
    "-T",
    SERVICE,
    "node",
    "dist/src/cli.js",
    "admin",
    ...argv,
    "--data-dir",
    "/data",
    "--master-key-file",
    "/run/secrets/master_key",
  ]);
}

async function waitHealthy(timeoutMs = 120_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const probe = await fetch(`http://127.0.0.1:${PORT}/ingest`, { method: "GET" }).catch(
      () => null,
    );
    if (probe && probe.status === 405) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("service did not become reachable on loopback in time");
}

function packageVersion(name) {
  try {
    const pkgPath = path.join(ROOT, "node_modules", ...name.split("/"), "package.json");
    return JSON.parse(readFileSync(pkgPath, "utf8")).version;
  } catch {
    try {
      return require(`${name}/package.json`).version;
    } catch {
      return "unknown";
    }
  }
}

function assertBuckets(result, clientLabel) {
  const sc = result?.structuredContent;
  if (!sc || !Array.isArray(sc.buckets)) {
    fail(`${clientLabel}: missing structuredContent.buckets`);
    return;
  }
  if (sc.buckets.length !== EXPECTED_WEEKS.length) {
    fail(
      `${clientLabel}: expected ${EXPECTED_WEEKS.length} weeks, got ${sc.buckets.length}: ${JSON.stringify(sc.buckets)}`,
    );
    return;
  }
  for (let i = 0; i < EXPECTED_WEEKS.length; i++) {
    const got = sc.buckets[i];
    const exp = EXPECTED_WEEKS[i];
    if (
      got.count !== exp.count ||
      got.avg !== exp.avg ||
      got.bucket !== exp.bucket ||
      Object.keys(got).sort().join(",") !== "avg,bucket,count"
    ) {
      fail(`${clientLabel}: week[${i}] got ${JSON.stringify(got)} expected ${JSON.stringify(exp)}`);
    }
  }
}

function assertOpaqueDenied(err, clientLabel) {
  if (!err || typeof err !== "object") {
    fail(`${clientLabel}: steps denial missing error object`);
    return;
  }
  const code = err.code;
  const message = String(err.message ?? "");
  const dataCode = err.data && typeof err.data === "object" ? err.data.code : undefined;
  // Official SDK prefixes the wire message once: "MCP error -32000: PERMISSION_DENIED".
  if (code !== -32000) fail(`${clientLabel}: steps denial code=${code}, want -32000`);
  if (!message.includes("PERMISSION_DENIED")) {
    fail(`${clientLabel}: steps denial message=${JSON.stringify(message)}`);
  }
  if (dataCode !== "PERMISSION_DENIED") {
    fail(`${clientLabel}: steps denial data.code=${JSON.stringify(dataCode)}`);
  }
}

async function callStepsExpectDeny(client, clientLabel) {
  try {
    const unexpected = await client.callTool({
      name: "health_aggregate",
      arguments: { metric: "steps" },
    });
    fail(`${clientLabel}: steps must deny, got ${JSON.stringify(unexpected)}`);
    return null;
  } catch (err) {
    assertOpaqueDenied(err, clientLabel);
    return {
      code: err.code,
      message: err.message,
      data: err.data,
    };
  }
}

async function runHttpClient(token) {
  log("--- client: Streamable HTTP (SDK) ---");
  const seen = [];
  const capturingFetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    seen.push({
      url: String(input),
      origin: headers.get("origin"),
      authorization: headers.get("authorization") ? "Bearer ***" : null,
    });
    return fetch(input, init);
  };
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: capturingFetch,
  });
  const client = new Client({ name: "tonacle-prove-http", version: "0.0.0" });
  await client.connect(transport);
  note("http/initialize", { ok: true, client: "tonacle-prove-http" });

  const listed = await client.listTools();
  const names = listed.tools.map((t) => t.name);
  note("http/tools/list", { names });
  if (names.length !== 1 || names[0] !== "health_aggregate") {
    fail(`http tools/list unexpected: ${JSON.stringify(names)}`);
  }

  const hr = await client.callTool({
    name: "health_aggregate",
    arguments: { metric: "heart_rate" },
  });
  note("http/tools/call health_aggregate heart_rate", hr.structuredContent ?? hr);
  assertBuckets(hr, "http");

  const denied = await callStepsExpectDeny(client, "http");
  note("http/tools/call health_aggregate steps", denied);

  if (seen.some((s) => s.origin != null)) {
    fail(`http client set Origin unexpectedly: ${JSON.stringify(seen)}`);
  }
  note("http/headers", {
    origin: null,
    host: `derived from URL → 127.0.0.1:${PORT}`,
    samples: seen.length,
  });

  await client.close();
}

async function assertMcpRemoteHeaders(token) {
  log("--- mcp-remote Host/Origin MITM ---");
  const mitmPort = 18787;
  const records = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    records.push({
      method: req.method,
      url: req.url,
      host: req.headers.host ?? null,
      origin: req.headers.origin ?? null,
      authorization: req.headers.authorization ? "Bearer ***" : null,
    });
    // Forward to the vault; Node fetch sets Host from the upstream URL (8787).
    const upstreamHeaders = {
      authorization: req.headers.authorization ?? "",
      accept: req.headers.accept ?? "application/json, text/event-stream",
      "content-type": req.headers["content-type"] ?? "application/json",
    };
    if (req.headers["mcp-session-id"]) {
      upstreamHeaders["mcp-session-id"] = req.headers["mcp-session-id"];
    }
    if (req.headers.origin) upstreamHeaders.origin = req.headers.origin;
    const upstream = await fetch(`http://127.0.0.1:${PORT}${req.url}`, {
      method: req.method,
      headers: upstreamHeaders,
      body: ["GET", "HEAD"].includes(req.method ?? "") ? undefined : body,
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
    });
    res.end(text);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(mitmPort, "127.0.0.1", resolve);
  });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      MCP_REMOTE,
      `http://127.0.0.1:${mitmPort}${MCP_PATH}`,
      "--header",
      `Authorization: Bearer ${token}`,
      "--no-oauth",
    ],
    stderr: "pipe",
  });
  const remoteStderr = [];
  transport.stderr?.on("data", (d) => remoteStderr.push(String(d)));
  const client = new Client({ name: "tonacle-prove-remote-mitm", version: "0.0.0" });
  try {
    await client.connect(transport);
    await client.listTools();
    await client.callTool({
      name: "health_aggregate",
      arguments: { metric: "heart_rate" },
    });
  } finally {
    await client.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }

  if (records.length === 0) fail("mcp-remote MITM saw zero requests");
  const expectedHost = `127.0.0.1:${mitmPort}`;
  for (const r of records) {
    if (r.host !== expectedHost) {
      fail(`mcp-remote Host rewritten/wrong: got ${JSON.stringify(r.host)} want ${expectedHost}`);
    }
    if (r.origin != null) {
      fail(`mcp-remote added Origin: ${JSON.stringify(r.origin)} on ${r.method} ${r.url}`);
    }
  }
  note("mcp-remote/Host-Origin", {
    finding:
      "mcp-remote does not rewrite Host and does not add Origin; Host is the URL authority",
    expectedHost,
    samples: records.slice(0, 3),
    totalRequests: records.length,
  });
  if (remoteStderr.join("").includes("StreamableHTTPClientTransport") === false) {
    // Soft signal only — still require header assertions above.
    log("warn: mcp-remote stderr missing StreamableHTTPClientTransport mention");
  }
}

async function runMcpRemoteClient(token) {
  log("--- client: mcp-remote stdio → HTTP ---");
  if (!existsSync(MCP_REMOTE)) {
    throw new Error(`mcp-remote missing at ${MCP_REMOTE} — run npm ci`);
  }
  const remoteStderr = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      MCP_REMOTE,
      MCP_URL,
      "--header",
      `Authorization: Bearer ${token}`,
      "--no-oauth",
    ],
    stderr: "pipe",
  });
  transport.stderr?.on("data", (d) => {
    const text = String(d);
    remoteStderr.push(text);
    for (const line of text.split(/\r?\n/)) {
      if (line.includes("[Local→Remote]") || line.includes("[Remote→Local]")) {
        note("mcp-remote/stdio", line.trim());
      }
    }
  });
  const client = new Client({ name: "tonacle-prove-remote", version: "0.0.0" });
  await client.connect(transport);
  note("mcp-remote/initialize", { ok: true, client: "tonacle-prove-remote" });

  const listed = await client.listTools();
  const names = listed.tools.map((t) => t.name);
  note("mcp-remote/tools/list", { names });
  if (names.length !== 1 || names[0] !== "health_aggregate") {
    fail(`mcp-remote tools/list unexpected: ${JSON.stringify(names)}`);
  }

  const hr = await client.callTool({
    name: "health_aggregate",
    arguments: { metric: "heart_rate" },
  });
  note("mcp-remote/tools/call health_aggregate heart_rate", hr.structuredContent ?? hr);
  assertBuckets(hr, "mcp-remote");

  const denied = await callStepsExpectDeny(client, "mcp-remote");
  note("mcp-remote/tools/call health_aggregate steps", denied);

  await client.close();
}

function importCsv() {
  if (!existsSync(CSV_HOST)) throw new Error(`missing ${CSV_HOST}`);
  // Image excludes examples/ — pipe CSV into the container then import.
  const write = spawnSync(
    "docker",
    [...COMPOSE, "exec", "-T", "-u", UID, SERVICE, "sh", "-c", "cat > /tmp/heart-rate-weeks.csv"],
    { cwd: ROOT, encoding: "utf8", input: readFileSync(CSV_HOST) },
  );
  if (write.status !== 0) {
    throw new Error(`csv pipe failed: ${write.stderr || write.stdout}`);
  }
  const imp = admin([
    "import-csv",
    "--domain",
    "health",
    "--source",
    "export-montre",
    "--sensitivity",
    "secret",
    "--file",
    "/tmp/heart-rate-weeks.csv",
  ]);
  log(`import-csv: ${imp.stdout.trim()}`);
  const body = JSON.parse(imp.stdout);
  if (body.imported !== 17 || body.skipped !== 0) {
    fail(`import-csv unexpected: ${imp.stdout.trim()}`);
  }
}

function mintToken() {
  const expires = new Date(Date.now() + 2 * 3600_000).toISOString();
  const policy = {
    domains: ["health"],
    kinds: ["metric"],
    allowed_fields: ["value"],
    mode: "aggregate_only",
    min_bucket_size: 5,
    max_sensitivity: "secret",
    granularity: "week",
    allowed_metrics: ["heart_rate"],
    not_before: "2024-11-04T00:00:00.000Z",
    expires_at: expires,
  };
  const b64 = Buffer.from(JSON.stringify(policy)).toString("base64");
  compose([
    "exec",
    "-T",
    SERVICE,
    "sh",
    "-c",
    `echo ${b64} | base64 -d > /tmp/policy.json && chmod 600 /tmp/policy.json`,
  ]);
  const mint = admin(["mint-mcp-token", "--policy-file", "/tmp/policy.json"]);
  const parsed = JSON.parse(mint.stdout);
  if (!parsed.token || !parsed.token_id) throw new Error(`mint failed: ${mint.stdout}`);
  note("mint", { token_id: parsed.token_id, expires_at: expires });
  return parsed;
}

function verifyAudit(tokenId) {
  const out = admin(["verify-audit"]);
  log(`verify-audit: ${out.stdout.trim()}`);
  const body = JSON.parse(out.stdout);
  if (body.ok !== true) fail(`verify-audit not ok: ${out.stdout}`);
  const entries = body.entries ?? [];
  const allows = entries.filter((e) => e.decision === "allow" && e.token_id === tokenId);
  const denials = entries.filter((e) => e.decision === "deny" && e.token_id === tokenId);
  note("verify-audit", {
    ok: body.ok,
    resets: body.resets,
    allowCount: allows.length,
    denyCount: denials.length,
    sample: entries.slice(-6),
  });
  if (allows.length < 1) fail("verify-audit: expected ≥1 allow for MCP token");
  if (denials.length < 1) fail("verify-audit: expected ≥1 deny for MCP token (steps)");
}

function prepareSecrets() {
  mkdirSync(secretsDir, { recursive: true });
  chmodSync(secretsDir, 0o700);
  const getent = sh(["getent", "passwd", UID], { allowFail: true });
  if (getent.status === 0) {
    throw new Error(
      `getent passwd ${UID} is non-empty — refuse colliding with image USER:\n${getent.stdout}`,
    );
  }
  // A previous run may have left a 0400 file owned by UID 10001.
  if (existsSync(keyFile)) {
    sh(["sudo", "-n", "rm", "-f", keyFile], { allowFail: true });
    rmSync(keyFile, { force: true });
  }
  writeFileSync(keyFile, `${MASTER_KEY}\n`, { mode: 0o400 });
  chmodSync(keyFile, 0o400);
  ownedKey = true;
  const chown = sh(["sudo", "-n", "chown", `${UID}:${UID}`, keyFile], { allowFail: true });
  if (chown.status !== 0) {
    throw new Error(
      `could not chown master key to ${UID}:${UID}: ${chown.stderr || chown.stdout}`,
    );
  }
  const keyStat = sh(["stat", "-c", "%a %u:%g", keyFile]).stdout.trim();
  if (keyStat !== `400 ${UID}:${UID}`) {
    throw new Error(`expected master key 400 ${UID}:${UID}, got ${keyStat}`);
  }
}

function printVersions() {
  const dockerV = sh(["docker", "--version"]).stdout.trim();
  const composeV = sh(["docker", "compose", "version"]).stdout.trim();
  const imageUser = docker([
    "image",
    "inspect",
    IMAGE,
    "--format",
    "{{.Config.User}}",
  ]).stdout.trim();
  const imageNode = docker(
    ["run", "--rm", "--entrypoint", "node", IMAGE, "-v"],
    { allowFail: true },
  ).stdout.trim();
  const versions = {
    hostNode: process.version,
    imageNode: imageNode || "unknown",
    mcpSdk: packageVersion("@modelcontextprotocol/sdk"),
    mcpRemote: packageVersion("mcp-remote"),
    docker: dockerV,
    compose: composeV,
    image: IMAGE,
    imageUser,
  };
  note("versions", versions);
  return versions;
}

function cleanup() {
  compose(["down", "-v"], { allowFail: true });
  if (ownedKey && existsSync(keyFile)) {
    // May be owned by 10001 — best-effort remove.
    sh(["sudo", "-n", "rm", "-f", keyFile], { allowFail: true });
    rmSync(keyFile, { force: true });
  }
  rmSync(work, { recursive: true, force: true });
}

async function main() {
  if (!existsSync(MCP_REMOTE)) {
    throw new Error("mcp-remote not installed — run npm ci (pinned in package-lock)");
  }
  prepareSecrets();
  log(`work=${work}`);
  log("building image (local only, no registry push)");
  compose(["build", SERVICE]);
  compose(["down", "-v"], { allowFail: true });
  compose(["up", "-d", SERVICE]);

  try {
    await waitHealthy();
    const idOut = compose(["exec", "-T", SERVICE, "id", "-u"]).stdout.trim();
    if (idOut !== UID) fail(`compose exec uid=${idOut}, want ${UID}`);

    importCsv();
    const minted = mintToken();

    await runHttpClient(minted.token);
    await assertMcpRemoteHeaders(minted.token);
    await runMcpRemoteClient(minted.token);
    verifyAudit(minted.token_id);
    printVersions();

    writeFileSync(
      path.join(work, "transcript.json"),
      `${JSON.stringify(transcript, null, 2)}\n`,
    );
    // Keep a copy under /tmp for the agent report when CI/local allow it.
    writeFileSync("/tmp/tonacle-prove-mcp-transcript.json", `${JSON.stringify(transcript, null, 2)}\n`);
  } finally {
    const logs = compose(["logs", "--no-color", "--tail", "80", SERVICE], { allowFail: true });
    log("--- compose logs (tail) ---");
    process.stdout.write(logs.stdout ?? "");
    process.stderr.write(logs.stderr ?? "");
    cleanup();
  }

  if (failed) {
    log("PROVE FAILED");
    process.exit(1);
  }
  log("PROVE OK");
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : err}\n`);
  try {
    cleanup();
  } catch {
    // ignore
  }
  process.exit(1);
});
