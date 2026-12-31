#!/usr/bin/env node
/**
 * End-to-end Docker install smoke + Sécu QA gates.
 * Encodes: non-root PID 1, /data 0700 ownership, read_only FS, loopback publish,
 * master key absent from inspect env / image history / image filesystem,
 * ingest → MCP aggregate → verify-audit → restart persistence.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPOSE = ["compose", "-f", path.join(ROOT, "docker-compose.yml")];
const IMAGE = "tonacle:local";
const SERVICE = "tonacle";
const PORT = 8787;
const URL = `http://127.0.0.1:${PORT}`;
const UID = "10001";

const work = mkdtempSync(path.join(tmpdir(), "tonacle-docker-smoke-"));
const secretsDir = path.join(ROOT, "secrets");
const keyFile = path.join(secretsDir, "master.key");
const policyFile = path.join(work, "policy.json");

/** Unique key material — must never appear in image or inspect env. */
const MASTER_KEY = `smoke-${Date.now()}-${Math.random().toString(16).slice(2)}-${"x".repeat(24)}`;

let failed = false;

function log(msg) {
  process.stdout.write(`[docker-smoke] ${msg}\n`);
}

function fail(msg) {
  failed = true;
  log(`FAIL: ${msg}`);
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
  // Image USER is 10001 — no `-u` override.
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

function assertIncludes(hay, needle, label) {
  if (!hay.includes(needle)) fail(`${label}: missing ${JSON.stringify(needle)}`);
}

function assertExcludes(hay, needle, label) {
  if (hay.includes(needle)) fail(`${label}: must not contain master key material`);
}

async function waitHealthy(timeoutMs = 120_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const probe = await fetch(`${URL}/ingest`, { method: "GET" }).catch(() => null);
    if (probe && probe.status === 405) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("service did not become reachable on loopback in time");
}

function imageSizeBytes() {
  const out = docker(["image", "inspect", IMAGE, "--format", "{{.Size}}"]).stdout.trim();
  return Number(out);
}

function assertDataDirPerms() {
  const mode = compose(["exec", "-T", SERVICE, "stat", "-c", "%a", "/data"]).stdout.trim();
  const owner = compose(["exec", "-T", SERVICE, "stat", "-c", "%u:%g", "/data"]).stdout.trim();
  log(`/data mode=${mode} owner=${owner}`);
  if (mode !== "700") fail(`/data mode must be 700, got ${mode}`);
  if (owner !== `${UID}:${UID}`) fail(`/data owner must be ${UID}:${UID}, got ${owner}`);
}

function assertImageUser() {
  const user = docker(["image", "inspect", IMAGE, "--format", "{{.Config.User}}"]).stdout.trim();
  log(`image Config.User=${user}`);
  if (user !== UID && user !== `${UID}:${UID}`) {
    fail(`image Config.User must be ${UID}, got ${JSON.stringify(user)}`);
  }
}

function assertNonRoot() {
  // No `-u`: default compose exec must already be UID 10001.
  const idOut = compose(["exec", "-T", SERVICE, "id", "-u"]).stdout.trim();
  log(`compose exec id -u=${idOut}`);
  if (idOut !== UID) fail(`compose exec without -u must be uid ${UID}, got ${idOut}`);

  const pid1 = compose(["exec", "-T", SERVICE, "stat", "-c", "%u", "/proc/1"]).stdout.trim();
  log(`pid1 uid=${pid1}`);
  if (pid1 !== UID) fail(`PID 1 must run as uid ${UID}, got ${pid1}`);
}

function assertNoCapabilities() {
  const caps = compose([
    "exec",
    "-T",
    SERVICE,
    "sh",
    "-c",
    "grep -E '^(CapEff|CapPrm|CapBnd):' /proc/1/status",
  ]).stdout.trim();
  log(`capabilities:\n${caps}`);
  for (const line of caps.split("\n")) {
    const m = /^(Cap\w+):\s*([0-9a-fA-F]+)\s*$/.exec(line);
    if (!m) continue;
    if (!/^0+$/.test(m[2])) {
      fail(`${m[1]} must be all-zero under cap_drop ALL, got ${m[2]}`);
    }
  }
}

function assertReadOnlyFs() {
  const w = compose(
    ["exec", "-T", SERVICE, "sh", "-c", "echo x > /app/should-fail 2>&1; echo EXIT:$?"],
    { allowFail: true },
  );
  const out = `${w.stdout}${w.stderr}`;
  if (out.includes("EXIT:0")) fail("write outside /data unexpectedly succeeded");
  log("read_only: write outside /data failed as expected");
  const dataWrite = compose([
    "exec",
    "-T",
    SERVICE,
    "sh",
    "-c",
    "echo ok > /data/.smoke-write && rm -f /data/.smoke-write && echo EXIT:$?",
  ]);
  if (!dataWrite.stdout.includes("EXIT:0")) fail("write to /data must succeed");
}

function postMcpAuthority(opts) {
  const body = opts.body ?? JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  const omitHost = opts.hostHeader === undefined || opts.hostHeader === null;
  // HTTP/1.1 without Host → Node 400 before the app; use HTTP/1.0 for absent Host.
  if (omitHost) {
    return new Promise((resolve, reject) => {
      import("node:net").then(({ connect }) => {
        const lines = [
          "POST /mcp HTTP/1.0",
          "content-type: application/json",
          "accept: application/json, text/event-stream",
          `content-length: ${Buffer.byteLength(body)}`,
        ];
        if (opts.origin !== undefined) lines.push(`origin: ${opts.origin}`);
        if (opts.authorization) lines.push(`authorization: ${opts.authorization}`);
        const payload = `${lines.join("\r\n")}\r\n\r\n${body}`;
        const sock = connect({ host: "127.0.0.1", port: PORT }, () => sock.write(payload));
        const chunks = [];
        sock.on("data", (c) => chunks.push(c));
        sock.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const split = raw.indexOf("\r\n\r\n");
          const head = split >= 0 ? raw.slice(0, split) : raw;
          const bodyText = split >= 0 ? raw.slice(split + 4) : "";
          const m = /^HTTP\/\d+\.\d+ (\d+)/.exec(head.split("\r\n")[0] ?? "");
          resolve({ status: m ? Number(m[1]) : 0, body: bodyText });
        });
        sock.on("error", reject);
      }, reject);
    });
  }
  return new Promise((resolve, reject) => {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "content-length": String(Buffer.byteLength(body)),
      host: opts.hostHeader,
    };
    if (opts.origin !== undefined) headers.origin = opts.origin;
    if (opts.authorization) headers.authorization = opts.authorization;
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: PORT,
        path: "/mcp",
        method: "POST",
        headers,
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
}

/** Closed /mcp Host/Origin denial table via the published Docker port. */
async function assertRebindingViaPublishedPort(mcpToken) {
  const auth = `Bearer ${mcpToken}`;
  const good = `127.0.0.1:${PORT}`;
  const denials = [
    { id: "host-absent", hostHeader: null, origin: undefined },
    { id: "host-evil", hostHeader: "evil.test", origin: undefined },
    { id: "host-localhost-wrong-port", hostHeader: `localhost:${PORT + 1}`, origin: undefined },
    { id: "origin-null", hostHeader: good, origin: "null" },
    { id: "origin-https", hostHeader: good, origin: `https://localhost:${PORT}` },
    {
      id: "origin-localhost-wrong-port",
      hostHeader: good,
      origin: `http://localhost:${PORT + 1}`,
    },
    { id: "origin-evil", hostHeader: good, origin: "http://evil.test" },
  ];
  for (const row of denials) {
    const r = await postMcpAuthority({
      hostHeader: row.hostHeader,
      origin: row.origin,
      authorization: auth,
    });
    log(`rebinding ${row.id}: ${r.status} ${r.body}`);
    if (r.status !== 403) fail(`${row.id}: expected 403, got ${r.status}`);
    if (r.body !== '{"error":{"code":"FORBIDDEN"}}') {
      fail(`${row.id}: unexpected body ${r.body}`);
    }
  }
  const evil = await postMcpAuthority({ hostHeader: "evil.test", authorization: auth });
  if (evil.status !== 403 || evil.body !== '{"error":{"code":"FORBIDDEN"}}') {
    fail(`Host evil.test must be 403 FORBIDDEN, got ${evil.status} ${evil.body}`);
  } else log("rebinding Host evil.test → 403");

  const okAbsent = await postMcpAuthority({ hostHeader: good, authorization: auth });
  log(`rebinding good Host Origin absent: ${okAbsent.status}`);
  if (okAbsent.status === 403 && okAbsent.body === '{"error":{"code":"FORBIDDEN"}}') {
    fail("good Host Origin absent must not be Host/Origin FORBIDDEN");
  }

  const okExact = await postMcpAuthority({
    hostHeader: good,
    origin: `http://${good}`,
    authorization: auth,
  });
  log(`rebinding good Host Origin exact: ${okExact.status}`);
  if (okExact.status === 403 && okExact.body === '{"error":{"code":"FORBIDDEN"}}') {
    fail("good Host Origin exact must not be Host/Origin FORBIDDEN");
  }
  log("rebinding table via published port OK");
}

function assertLoopbackOnly() {
  const ips = sh([
    "bash",
    "-c",
    "ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1",
  ])
    .stdout.trim()
    .split("\n")
    .filter(Boolean);
  log(`non-loopback addrs: ${ips.join(",") || "(none)"}`);
  for (const ip of ips) {
    const r = spawnSync(
      "curl",
      [
        "-sS",
        "-o",
        "/dev/null",
        "-w",
        "%{http_code}",
        "--connect-timeout",
        "2",
        `http://${ip}:${PORT}/ingest`,
      ],
      { encoding: "utf8" },
    );
    if (r.status === 0 && r.stdout && r.stdout !== "000") {
      fail(`port ${PORT} reachable on non-loopback ${ip} (http ${r.stdout})`);
    }
  }
  const loop = spawnSync(
    "curl",
    ["-sS", "-o", "/dev/null", "-w", "%{http_code}", "--connect-timeout", "2", `${URL}/ingest`],
    { encoding: "utf8" },
  );
  if (loop.stdout !== "405") fail(`loopback /ingest expected 405, got ${loop.stdout}`);
  log("publish is loopback-only");
}

function assertKeyAbsentFromImage() {
  const inspect = docker(["inspect", IMAGE]).stdout;
  assertExcludes(inspect, MASTER_KEY, "docker inspect image");
  if (/TONACLE_MASTER_KEY=|MASTER_KEY=/.test(inspect)) {
    fail("image inspect advertises a master-key environment variable");
  }

  const history = docker(["history", "--no-trunc", IMAGE]).stdout;
  assertExcludes(history, MASTER_KEY, "docker history");
  if (/master\.key|TONACLE_MASTER_KEY|MASTER_KEY=/.test(history)) {
    fail("docker history mentions master key path/env");
  }

  const name = `tonacle-smoke-fs-${process.pid}`;
  docker(["rm", "-f", name], { allowFail: true });
  docker(["create", "--name", name, "--entrypoint", "true", IMAGE]);
  try {
    const exportTar = path.join(work, "imagefs.tar");
    execFileSync("docker", ["export", name, "-o", exportTar], { cwd: ROOT });
    const grep = spawnSync(
      "grep",
      ["-a", "-F", "-c", "--", MASTER_KEY, exportTar],
      { encoding: "utf8" },
    );
    // grep exit 1 = no match; exit 0 = matches
    if (grep.status === 0) {
      fail(`master key found in image filesystem export (count=${(grep.stdout ?? "").trim()})`);
    } else {
      log("master key absent from image filesystem export");
    }

    const findSecrets = spawnSync(
      "bash",
      ["-c", `tar -tf ${JSON.stringify(exportTar)} | grep -E 'secrets/master|master\\.key$' || true`],
      { encoding: "utf8" },
    );
    if ((findSecrets.stdout ?? "").trim()) {
      fail(`image contains secret paths:\n${findSecrets.stdout}`);
    }
  } finally {
    docker(["rm", "-f", name], { allowFail: true });
  }
}

function assertKeyAbsentFromContainerInspect() {
  const ctr = compose(["ps", "-q", SERVICE]).stdout.trim();
  if (!ctr) {
    fail("no container id for inspect");
    return;
  }
  const cInspect = docker(["inspect", ctr]).stdout;
  assertExcludes(cInspect, MASTER_KEY, "docker inspect container");
  let envBlock = "";
  try {
    envBlock = JSON.stringify(JSON.parse(cInspect)[0]?.Config?.Env ?? []);
  } catch {
    envBlock = cInspect;
  }
  assertExcludes(envBlock, MASTER_KEY, "container Config.Env");
  if (/TONACLE_MASTER_KEY=|MASTER_KEY=/.test(envBlock)) {
    fail("forbidden master-key environment variable present in container inspect");
  }
  log("master key absent from container inspect env");
}

function assertMinimalImage() {
  const script = [
    "test ! -d /app/test",
    "test ! -d /app/harness",
    "test ! -d /app/dist/harness",
    "test ! -e /usr/bin/g++",
    "test ! -e /usr/bin/gcc",
    "test ! -d /app/node_modules/vitest",
    "test ! -d /app/node_modules/typescript",
    "test -x /usr/bin/flock",
    "test -d /data",
    "test \"$(stat -c '%a %u:%g' /data)\" = '700 10001:10001'",
  ].join(" && ");
  const r = docker(["run", "--rm", "--entrypoint", "sh", "--user", "0", IMAGE, "-c", script], {
    allowFail: true,
  });
  if (r.status !== 0) {
    fail(`image gate failed:\n${r.stdout}\n${r.stderr}`);
  } else {
    log("image has no test/harness/compiler/devDeps; flock present; /data 0700 10001");
  }
}

async function flow() {
  writeFileSync(
    policyFile,
    JSON.stringify({
      domains: ["health"],
      kinds: ["metric"],
      allowed_fields: ["value"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      max_sensitivity: "secret",
      granularity: "all",
      allowed_metrics: ["heart_rate"],
      not_before: "1969-12-29T00:00:00Z",
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    }),
  );

  const ingest = admin(["mint-ingest-token", "--domain", "health", "--source", "montre"]);
  const ingestToken = JSON.parse(ingest.stdout).token;

  async function ingestPoint(occurredAt, heartRate) {
    const res = await fetch(`${URL}/ingest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ingestToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        domain: "health",
        source: "montre",
        sensitivity: "secret",
        occurred_at: occurredAt,
        metrics: { heart_rate: heartRate },
      }),
    });
    const text = await res.text();
    return { status: res.status, text };
  }

  for (let i = 0; i < 5; i++) {
    const { status, text } = await ingestPoint(`2026-01-01T00:0${i}:00Z`, 60 + i * 10);
    log(`ingest ${i}: ${status} ${text}`);
    if (status !== 200) fail(`ingest failed: ${status} ${text}`);
  }

  // Identical replay occupies import_keys as skip → 200, no conflict budget hit.
  {
    const { status, text } = await ingestPoint("2026-01-01T00:00:00Z", 60);
    log(`ingest replay identical: ${status} ${text}`);
    if (status !== 200) fail(`identical replay must be 200, got ${status} ${text}`);
  }

  // Value conflict → 409 CONFLICT with index/metric only (never the stored value).
  {
    const { status, text } = await ingestPoint("2026-01-01T00:00:00Z", 999);
    log(`ingest conflict: ${status} ${text}`);
    if (status !== 409) fail(`conflict must be 409, got ${status} ${text}`);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      fail(`conflict body is not JSON: ${text}`);
      body = {};
    }
    if (body.error !== "CONFLICT" || body.metric !== "heart_rate" || body.index !== 0) {
      fail(`unexpected 409 shape: ${text}`);
    }
    if (!Object.keys(body).every((k) => k === "error" || k === "index" || k === "metric")) {
      fail(`409 body must only expose error/index/metric: ${text}`);
    }
    if (/\b60\b|\b999\b/.test(text)) fail(`409 body leaked a value: ${text}`);
  }

  // Budget: the conflict that pushes hits above INGEST_CONFLICT_LIMIT (10) returns 429
  // on that same request (rate-limit audit), then further writes stay 429 until restart.
  {
    let saw429 = false;
    for (let i = 0; i < 12; i++) {
      const { status, text } = await ingestPoint("2026-01-01T00:00:00Z", 1000 + i);
      log(`ingest budget ${i}: ${status} ${text}`);
      if (status === 409) continue;
      if (status === 429) {
        if (!text.includes("TOO_MANY_REQUESTS")) fail(`429 body missing TOO_MANY_REQUESTS: ${text}`);
        saw429 = true;
        break;
      }
      fail(`budget conflict ${i} expected 409 or 429, got ${status} ${text}`);
    }
    if (!saw429) fail("conflict budget never returned 429");
    const again = await ingestPoint("2026-01-01T00:05:00Z", 42);
    log(`ingest while rate-limited: ${again.status} ${again.text}`);
    if (again.status !== 429) fail(`expected continued 429, got ${again.status} ${again.text}`);
  }

  const policyB64 = Buffer.from(readFileSync(policyFile)).toString("base64");
  compose([
    "exec",
    "-T",
    SERVICE,
    "sh",
    "-c",
    `echo ${policyB64} | base64 -d > /tmp/policy.json && chmod 600 /tmp/policy.json`,
  ]);
  const mcpMint = admin(["mint-mcp-token", "--policy-file", "/tmp/policy.json"]);
  const mcp = JSON.parse(mcpMint.stdout);
  log(`mcp token_id=${mcp.token_id}`);

  await assertRebindingViaPublishedPort(mcp.token);

  const mcpRes = await fetch(`${URL}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${mcp.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "health_aggregate", arguments: { metric: "heart_rate" } },
    }),
  });
  const mcpText = await mcpRes.text();
  log(`mcp: ${mcpText}`);
  if (!mcpText.includes('"count"') || !mcpText.includes('"avg"')) {
    fail("MCP aggregate missing count/avg");
  }

  const audit = admin(["verify-audit"]);
  log(`verify-audit: ${audit.stdout.trim()}`);
  assertIncludes(audit.stdout, '"ok":true', "verify-audit");

  compose(["restart", SERVICE]);
  await waitHealthy();
  assertDataDirPerms();
  assertNonRoot();

  const audit2 = admin(["verify-audit"]);
  log(`verify-audit after restart: ${audit2.stdout.trim()}`);
  assertIncludes(audit2.stdout, '"ok":true', "verify-audit after restart");

  const mcp2 = await fetch(`${URL}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${mcp.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "health_aggregate", arguments: { metric: "heart_rate" } },
    }),
  });
  const mcp2Text = await mcp2.text();
  log(`mcp after restart: ${mcp2Text}`);
  if (!mcp2Text.includes('"count"')) fail("data not persistent across restart");
}

function runIsolation() {
  const r = sh(["node", path.join(ROOT, "scripts/docker-isolation.mjs")], { allowFail: true });
  process.stdout.write(r.stdout ?? "");
  process.stderr.write(r.stderr ?? "");
  if (r.status !== 0) fail("docker-isolation.mjs failed");
  else log("docker-isolation OK");
}

async function main() {
  mkdirSync(secretsDir, { recursive: true });
  chmodSync(secretsDir, 0o700);
  const secretsMode = sh(["stat", "-c", "%a", secretsDir]).stdout.trim();
  log(`secrets/ mode=${secretsMode}`);
  if (secretsMode !== "700") {
    throw new Error(`secrets/ must be mode 0700, got ${secretsMode}`);
  }

  // Doc R2: uid 10001 must not already be a host passwd entry (image USER).
  const getent = sh(["getent", "passwd", UID], { allowFail: true });
  if (getent.status === 0) {
    throw new Error(
      `getent passwd ${UID} is non-empty on the host — refuse colliding with image USER:\n${getent.stdout}`,
    );
  }
  log(`getent passwd ${UID}: empty (ok)`);

  // Mode before chown: after UID 10001 owns the file, this process cannot chmod it.
  writeFileSync(keyFile, `${MASTER_KEY}\n`, { mode: 0o400 });
  chmodSync(keyFile, 0o400);
  // Compose secret is read by USER 10001 — host file must match.
  const chown = sh(["sudo", "-n", "chown", `${UID}:${UID}`, keyFile], { allowFail: true });
  if (chown.status !== 0) {
    throw new Error(
      `could not chown master key to ${UID}:${UID}: ${chown.stderr || chown.stdout}`,
    );
  }
  const keyStat = sh(["stat", "-c", "%a %u:%g", keyFile]).stdout.trim();
  log(`host master key mode/owner=${keyStat}`);
  if (keyStat !== `400 ${UID}:${UID}`) {
    throw new Error(`expected master key 400 ${UID}:${UID}, got ${keyStat}`);
  }

  log(`work=${work}`);
  log("building image (no push)");
  compose(["build", SERVICE]);

  const size = imageSizeBytes();
  log(`image size bytes=${size} (~${(size / (1024 * 1024)).toFixed(1)} MiB)`);

  assertImageUser();
  assertMinimalImage();
  assertKeyAbsentFromImage();

  compose(["down", "-v"], { allowFail: true });
  compose(["up", "-d", SERVICE]);
  try {
    await waitHealthy();
    assertDataDirPerms();
    assertNonRoot();
    assertNoCapabilities();
    assertReadOnlyFs();
    assertLoopbackOnly();
    assertKeyAbsentFromContainerInspect();
    await flow();
    runIsolation();
  } finally {
    const logs = compose(["logs", "--no-color", SERVICE], { allowFail: true });
    log("--- compose logs ---");
    process.stdout.write(logs.stdout ?? "");
    process.stderr.write(logs.stderr ?? "");
    compose(["down", "-v"], { allowFail: true });
  }

  if (existsSync(keyFile)) rmSync(keyFile, { force: true });
  rmSync(work, { recursive: true, force: true });

  if (failed) {
    log("SMOKE FAILED");
    process.exit(1);
  }
  log("SMOKE OK");
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : err}\n`);
  try {
    compose(["down", "-v"], { allowFail: true });
  } catch {
    // ignore
  }
  if (existsSync(keyFile)) rmSync(keyFile, { force: true });
  process.exit(1);
});
