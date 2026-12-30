#!/usr/bin/env node
/**
 * Prove two MCP client shapes against a live Docker vault:
 *  1. Official SDK Streamable HTTP (Cursor-style URL + Authorization)
 *  2. mcp-remote stdio→HTTP bridge (Claude Desktop), driven by the official SDK over stdio
 *
 * Fail-closed: any mismatch exits non-zero. Pins mcp-remote via package-lock (no npx).
 *
 * Flags:
 *   --mutant-broad-token  mint allowed_metrics ["heart_rate","steps"] — must exit 1
 *
 * Compose project is isolated (`tonacle-prove-<pid>`) so `down -v` never touches
 * the default `tonacle` project. Master key lives only under the proof temp dir
 * (O_EXCL), mounted via docker-compose.prove-mcp.yml — never under secrets/.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROJECT = `tonacle-prove-${process.pid}`;
const COMPOSE_BASE = path.join(ROOT, "docker-compose.yml");
const COMPOSE_OVERRIDE = path.join(ROOT, "docker-compose.prove-mcp.yml");
const COMPOSE = [
  "compose",
  "-p",
  PROJECT,
  "-f",
  COMPOSE_BASE,
  "-f",
  COMPOSE_OVERRIDE,
];
const IMAGE = "tonacle:local";
const SERVICE = "tonacle";
const PORT = 8787;
const MCP_PATH = "/mcp";
const MCP_URL = `http://127.0.0.1:${PORT}${MCP_PATH}`;
const UID = "10001";
const CSV_HOST = path.join(ROOT, "examples/heart-rate-weeks.csv");
const MCP_REMOTE = path.join(ROOT, "node_modules/mcp-remote/dist/proxy.js");
const REPO_SECRETS_DIR = path.join(ROOT, "secrets");
const REPO_SECRETS_KEY = path.join(REPO_SECRETS_DIR, "master.key");

/** 17 heart_rate rows from examples/ + 15 synthetic steps (5×3 weeks). */
const EXPECTED_HEART_RATE_ROWS = 17;
const EXPECTED_STEPS_ROWS = 15;
const EXPECTED_IMPORTED = EXPECTED_HEART_RATE_ROWS + EXPECTED_STEPS_ROWS;
/** MCP token audit shape after evil-Host + 2×(heart_rate allow, steps deny) + mitm heart_rate. */
const EXPECTED_TOKEN_ALLOWS = 3;
const EXPECTED_TOKEN_DENIES = 3;

const EXPECTED_WEEKS = [
  { count: 5, avg: 69.2, bucket: "2024-W45" },
  { count: 5, avg: 84, bucket: "2024-W46" },
  { count: 5, avg: 80, bucket: "2024-W47" },
];

const SYNTHETIC_STEPS_LINES = [
  "2024-11-04T09:00:00Z,steps,1000",
  "2024-11-04T13:00:00Z,steps,1200",
  "2024-11-05T09:00:00Z,steps,1100",
  "2024-11-06T09:00:00Z,steps,1300",
  "2024-11-07T09:00:00Z,steps,1400",
  "2024-11-11T09:00:00Z,steps,2000",
  "2024-11-11T15:00:00Z,steps,2100",
  "2024-11-12T09:00:00Z,steps,2200",
  "2024-11-13T09:00:00Z,steps,2300",
  "2024-11-14T09:00:00Z,steps,2400",
  "2024-11-18T10:00:00+01:00,steps,3000",
  "2024-11-19T10:00:00+01:00,steps,3100",
  "2024-11-20T10:00:00+01:00,steps,3200",
  "2024-11-21T10:00:00+01:00,steps,3300",
  "2024-11-22T10:00:00+01:00,steps,3400",
];

const MUTANT_BROAD = process.argv.includes("--mutant-broad-token");

const work = mkdtempSync(path.join(tmpdir(), "tonacle-prove-mcp-"));
chmodSync(work, 0o700);
const proveKeyFile = path.join(work, "master.key");
const headerFile = path.join(work, "tonacle.headers");
const transcriptFile = path.join(work, "transcript.json");
const MASTER_KEY = `prove-${Date.now()}-${Math.random().toString(16).slice(2)}-${"y".repeat(24)}`;

/**
 * B1 witness: lstat metadata only (never open/read/chmod/create under secrets/).
 * @typedef {{ ino: string, dev: string, mode: string, uid: string, gid: string, size: string, mtimeNs: string }} LstatMeta
 * @type {{
 *   keyExisted: boolean,
 *   dirExisted: boolean,
 *   key: LstatMeta | null,
 *   dir: LstatMeta | null,
 * }}
 */
let witnessSnap = {
  keyExisted: false,
  dirExisted: false,
  key: null,
  dir: null,
};

const transcript = [];
let failed = false;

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
    env: { ...process.env, ...opts.env },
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
  return sh(["docker", ...args], {
    ...opts,
    env: {
      ...process.env,
      TONACLE_PROVE_MASTER_KEY_FILE: proveKeyFile,
      ...opts.env,
    },
  });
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

/** lstat without following symlinks; null on ENOENT. Never opens file content. */
function tryLstatMeta(filePath) {
  try {
    const st = lstatSync(filePath, { bigint: true });
    return {
      ino: st.ino.toString(),
      dev: st.dev.toString(),
      mode: st.mode.toString(),
      uid: st.uid.toString(),
      gid: st.gid.toString(),
      size: st.size.toString(),
      mtimeNs: st.mtimeNs.toString(),
    };
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function metaEqual(a, b) {
  if (a === null || b === null) return a === b;
  return (
    a.ino === b.ino &&
    a.dev === b.dev &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.gid === b.gid &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs
  );
}

/**
 * B1: snapshot secrets/ via lstat only. Never create/chmod/open/read under secrets/.
 * The proof never plants a witness — harness/CI does that when a positive test needs one.
 */
function snapshotSecretsWitness() {
  const key = tryLstatMeta(REPO_SECRETS_KEY);
  const dir = tryLstatMeta(REPO_SECRETS_DIR);
  witnessSnap = {
    keyExisted: key !== null,
    dirExisted: dir !== null,
    key,
    dir,
  };
  note("witness/before", {
    keyExisted: witnessSnap.keyExisted,
    dirExisted: witnessSnap.dirExisted,
    // Metadata only — never hash or key bytes.
    keyMeta: key,
    dirMeta: dir,
  });
}

function assertSecretsWitnessIntact() {
  const keyAfter = tryLstatMeta(REPO_SECRETS_KEY);
  const dirAfter = tryLstatMeta(REPO_SECRETS_DIR);
  note("witness/after", {
    keyExisted: keyAfter !== null,
    dirExisted: dirAfter !== null,
    keyMeta: keyAfter,
    dirMeta: dirAfter,
  });

  if (!witnessSnap.keyExisted) {
    if (keyAfter !== null) {
      fail("B1: secrets/master.key appeared during proof — must not create under secrets/");
    }
    if (!witnessSnap.dirExisted && dirAfter !== null) {
      fail("B1: secrets/ directory appeared during proof — must not create secrets/");
    }
    if (witnessSnap.dirExisted && !metaEqual(witnessSnap.dir, dirAfter)) {
      fail("B1: secrets/ lstat metadata changed while key was absent");
    }
    return;
  }

  // Key existed at start: must still exist with identical lstat metadata.
  if (keyAfter === null) {
    fail("B1: secrets/master.key missing after proof — must not delete repo secrets");
    return;
  }
  if (!metaEqual(witnessSnap.key, keyAfter)) {
    fail("B1: secrets/master.key lstat metadata changed (ino/dev/mode/uid/gid/size/mtimeNs)");
  }
  if (witnessSnap.dirExisted) {
    if (dirAfter === null) {
      fail("B1: secrets/ directory missing after proof");
      return;
    }
    if (!metaEqual(witnessSnap.dir, dirAfter)) {
      fail("B1: secrets/ directory lstat metadata changed");
    }
  }
}

/** Exclusive temp master key for the compose secret mount (never under secrets/). */
function prepareProveKey() {
  const getent = sh(["getent", "passwd", UID], { allowFail: true });
  if (getent.status === 0) {
    throw new Error(
      `getent passwd ${UID} is non-empty — refuse colliding with image USER:\n${getent.stdout}`,
    );
  }
  if (existsSync(proveKeyFile)) {
    throw new Error(`prove key already exists: ${proveKeyFile}`);
  }
  const fd = openSync(
    proveKeyFile,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o400,
  );
  try {
    writeSync(fd, `${MASTER_KEY}\n`);
  } finally {
    closeSync(fd);
  }
  chmodSync(proveKeyFile, 0o400);
  const chown = sh(["sudo", "-n", "chown", `${UID}:${UID}`, proveKeyFile], { allowFail: true });
  if (chown.status !== 0) {
    throw new Error(
      `could not chown prove key to ${UID}:${UID}: ${chown.stderr || chown.stdout}`,
    );
  }
  const keyStat = sh(["stat", "-c", "%a %u:%g", proveKeyFile]).stdout.trim();
  if (keyStat !== `400 ${UID}:${UID}`) {
    throw new Error(`expected prove key 400 ${UID}:${UID}, got ${keyStat}`);
  }
  note("prove-key", { path: proveKeyFile, modeOwner: keyStat });
}

function buildDemoCsv() {
  if (!existsSync(CSV_HOST)) throw new Error(`missing ${CSV_HOST}`);
  const hr = readFileSync(CSV_HOST, "utf8").trimEnd();
  const hrDataLines = hr.split(/\r?\n/).filter((l, i) => i > 0 && l.trim() !== "");
  if (hrDataLines.length !== EXPECTED_HEART_RATE_ROWS) {
    throw new Error(
      `examples/heart-rate-weeks.csv expected ${EXPECTED_HEART_RATE_ROWS} data rows, got ${hrDataLines.length}`,
    );
  }
  if (SYNTHETIC_STEPS_LINES.length !== EXPECTED_STEPS_ROWS) {
    throw new Error(`synthetic steps expected ${EXPECTED_STEPS_ROWS} lines`);
  }
  return `${hr}\n${SYNTHETIC_STEPS_LINES.join("\n")}\n`;
}

function writeHeaderFile(token) {
  writeFileSync(headerFile, `Authorization: Bearer ${token}\n`, { mode: 0o600 });
  chmodSync(headerFile, 0o600);
  const mode = sh(["stat", "-c", "%a", headerFile]).stdout.trim();
  if (mode !== "600") fail(`header-file mode ${mode}, want 600`);
}

function redactToken(text, token) {
  return text.split(token).join("***");
}

function assertTokenAbsentFromPs(pid, token, label) {
  if (pid == null) {
    fail(`${label}: mcp-remote pid missing — cannot assert ps -ww`);
    return;
  }
  const ps = sh(["ps", "-ww", "-p", String(pid), "-o", "args="], { allowFail: true });
  const argsLine = (ps.stdout ?? "").trim();
  const redacted = redactToken(argsLine, token);
  note(`${label}/ps`, { pid, argsPreview: redacted.slice(0, 200) });
  if (!argsLine) {
    fail(`${label}: ps -ww empty for pid ${pid}`);
    return;
  }
  if (argsLine.includes(token)) {
    fail(`${label}: token still visible in ps -ww (use --header-file, not --header)`);
  }
  if (!argsLine.includes(headerFile)) {
    fail(`${label}: expected header-file path in argv, got ${redacted.slice(0, 240)}`);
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
    fail(
      `${clientLabel}: steps must deny (allowlist), got success ${JSON.stringify(unexpected?.structuredContent ?? unexpected)}`,
    );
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

async function assertEvilHostDenied(token) {
  log("--- D1: Host evil.example → 403 ---");
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  const result = await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: PORT,
        path: MCP_PATH,
        method: "POST",
        headers: {
          host: "evil.example",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": String(Buffer.byteLength(body)),
          authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
  note("host/evil.example", result);
  if (result.status !== 403) fail(`Host evil.example expected 403, got ${result.status}`);
  if (result.body !== '{"error":{"code":"FORBIDDEN"}}') {
    fail(`Host evil.example unexpected body ${result.body}`);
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

function mcpRemoteArgs(url) {
  return [MCP_REMOTE, url, "--header-file", headerFile, "--no-oauth"];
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
    args: mcpRemoteArgs(`http://127.0.0.1:${mitmPort}${MCP_PATH}`),
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "tonacle-prove-remote-mitm", version: "0.0.0" });
  try {
    await client.connect(transport);
    assertTokenAbsentFromPs(transport.pid, token, "mcp-remote-mitm");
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
}

async function runMcpRemoteClient(token) {
  log("--- client: mcp-remote stdio → HTTP (--header-file) ---");
  if (!existsSync(MCP_REMOTE)) {
    throw new Error(`mcp-remote missing at ${MCP_REMOTE} — run npm ci`);
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: mcpRemoteArgs(MCP_URL),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (d) => {
    const text = String(d);
    for (const line of text.split(/\r?\n/)) {
      if (line.includes("[Local→Remote]") || line.includes("[Remote→Local]")) {
        note("mcp-remote/stdio", line.trim());
      }
    }
  });
  const client = new Client({ name: "tonacle-prove-remote", version: "0.0.0" });
  await client.connect(transport);
  assertTokenAbsentFromPs(transport.pid, token, "mcp-remote");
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
  const csv = buildDemoCsv();
  const write = spawnSync(
    "docker",
    [...COMPOSE, "exec", "-T", "-u", UID, SERVICE, "sh", "-c", "cat > /tmp/prove-mcp-demo.csv"],
    {
      cwd: ROOT,
      encoding: "utf8",
      input: csv,
      env: { ...process.env, TONACLE_PROVE_MASTER_KEY_FILE: proveKeyFile },
    },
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
    "/tmp/prove-mcp-demo.csv",
  ]);
  log(`import-csv: ${imp.stdout.trim()}`);
  const body = JSON.parse(imp.stdout);
  if (body.imported !== EXPECTED_IMPORTED || body.skipped !== 0) {
    fail(
      `import-csv unexpected: ${imp.stdout.trim()} (want imported=${EXPECTED_IMPORTED}, skipped=0; hr=${EXPECTED_HEART_RATE_ROWS}+steps=${EXPECTED_STEPS_ROWS})`,
    );
  }
  note("import-csv", {
    imported: body.imported,
    skipped: body.skipped,
    heart_rate: EXPECTED_HEART_RATE_ROWS,
    steps: EXPECTED_STEPS_ROWS,
  });
}

function mintToken() {
  const expires = new Date(Date.now() + 2 * 3600_000).toISOString();
  const allowed = MUTANT_BROAD ? ["heart_rate", "steps"] : ["heart_rate"];
  if (MUTANT_BROAD) {
    log("MUTANT: minting broad allowed_metrics [heart_rate, steps] — expect PROVE FAILED");
  }
  const policy = {
    domains: ["health"],
    kinds: ["metric"],
    allowed_fields: ["value"],
    mode: "aggregate_only",
    min_bucket_size: 5,
    max_sensitivity: "secret",
    granularity: "week",
    allowed_metrics: allowed,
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
  note("mint", {
    token_id: parsed.token_id,
    expires_at: expires,
    allowed_metrics: allowed,
    mutant_broad: MUTANT_BROAD,
  });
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
  const otherForToken = entries.filter(
    (e) => e.token_id === tokenId && e.decision !== "allow" && e.decision !== "deny",
  );
  note("verify-audit", {
    ok: body.ok,
    resets: body.resets,
    allowCount: allows.length,
    denyCount: denials.length,
    sample: entries.slice(-8),
  });
  if (allows.length !== EXPECTED_TOKEN_ALLOWS) {
    fail(
      `verify-audit: expected exactly ${EXPECTED_TOKEN_ALLOWS} allow for MCP token, got ${allows.length}`,
    );
  }
  if (denials.length !== EXPECTED_TOKEN_DENIES) {
    fail(
      `verify-audit: expected exactly ${EXPECTED_TOKEN_DENIES} deny for MCP token, got ${denials.length}`,
    );
  }
  if (otherForToken.length !== 0) {
    fail(`verify-audit: unexpected decisions for MCP token: ${JSON.stringify(otherForToken)}`);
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
    composeProject: PROJECT,
  };
  note("versions", versions);
  return versions;
}

function cleanup() {
  compose(["down", "-v"], { allowFail: true });
  // Only the proof temp dir — never secrets/ or repo data dirs.
  rmSync(work, { recursive: true, force: true });
}

async function main() {
  if (!existsSync(MCP_REMOTE)) {
    throw new Error("mcp-remote not installed — run npm ci (pinned in package-lock)");
  }
  if (!existsSync(COMPOSE_OVERRIDE)) {
    throw new Error(`missing compose override ${COMPOSE_OVERRIDE}`);
  }

  snapshotSecretsWitness();
  prepareProveKey();
  process.env.TONACLE_PROVE_MASTER_KEY_FILE = proveKeyFile;

  log(`work=${work} (0700)`);
  log(`compose project=${PROJECT} (isolated; down -v will not touch project "tonacle")`);
  log(`prove master key=${proveKeyFile} (not under secrets/)`);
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
    writeHeaderFile(minted.token);

    await assertEvilHostDenied(minted.token);
    await runHttpClient(minted.token);
    await assertMcpRemoteHeaders(minted.token);
    await runMcpRemoteClient(minted.token);
    verifyAudit(minted.token_id);
    printVersions();
    assertSecretsWitnessIntact();

    writeFileSync(transcriptFile, `${JSON.stringify(transcript, null, 2)}\n`, {
      mode: 0o600,
    });
    note("transcript", { path: transcriptFile });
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
