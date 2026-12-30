#!/usr/bin/env node
/**
 * Sécu QA — isolation du client IA.
 * Le compte « client IA » n’est PAS dans le groupe `docker`.
 * Depuis ce compte :
 *   - lecture de la clé maître → échec
 *   - lecture du volume /data et des bases → échec
 *   - `docker exec`, `docker cp`, `docker run -v <volume>` → échec
 *   - `tonacle admin` contre le coffre → échec
 *   - seul l’HTTP 127.0.0.1:<port> avec jeton MCP lecture → succès
 *
 * Prérequis : `docker compose` déjà up (docker-smoke appelle ce script).
 *
 * Note CI : si le socket Docker est world-writable (666), on le restreint
 * temporairement à 660 root:docker le temps des probes docker — sinon le
 * groupe docker n’a aucun effet et la preuve serait vacue.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPOSE_FILE = path.join(ROOT, "docker-compose.yml");
const SERVICE = "tonacle";
const PORT = 8787;
const CLIENT_USER = "tonacle-ai-client";
const UID = "10001";
const DOCKER_SOCK = "/var/run/docker.sock";
const NODE_BIN = process.execPath;
const DENY_RE =
  /permission denied|Cannot connect|Got permission denied|connect: permission|Permission denied|Permission refusée|dial unix|access denied/i;

let failed = false;
/** @type {string | null} */
let sockModeBefore = null;

function log(msg) {
  process.stdout.write(`[docker-isolation] ${msg}\n`);
}

function fail(msg) {
  failed = true;
  log(`FAIL: ${msg}`);
}

function sh(args, opts = {}) {
  return spawnSync(args[0], args.slice(1), {
    encoding: "utf8",
    cwd: ROOT,
    env: { ...process.env, PATH: `/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH ?? ""}` },
    ...opts,
  });
}

function docker(args, opts = {}) {
  return sh(["docker", ...args], opts);
}

function compose(args, opts = {}) {
  return docker(["compose", "-f", COMPOSE_FILE, ...args], opts);
}

function ensureClientUser() {
  const id = sh(["id", "-u", CLIENT_USER], { allowFail: true });
  if (id.status !== 0) {
    const add = sh(["sudo", "-n", "useradd", "--create-home", "--shell", "/bin/bash", CLIENT_USER]);
    if (add.status !== 0) {
      throw new Error(`useradd ${CLIENT_USER} failed: ${add.stderr}`);
    }
    log(`created user ${CLIENT_USER}`);
  }
  const clientUid = sh(["id", "-u", CLIENT_USER]).stdout.trim();
  log(`user ${CLIENT_USER} uid=${clientUid}`);
  // R2: never assign the image USER uid to the AI-client host account.
  if (clientUid === UID) {
    throw new Error(`${CLIENT_USER} must not use uid ${UID} (reserved for the container image)`);
  }
  const groups = sh(["id", "-nG", CLIENT_USER]).stdout.trim().split(/\s+/);
  if (groups.includes("docker")) {
    const rm = sh(["sudo", "-n", "gpasswd", "-d", CLIENT_USER, "docker"]);
    if (rm.status !== 0) {
      throw new Error(`could not remove ${CLIENT_USER} from docker: ${rm.stderr}`);
    }
    log(`removed ${CLIENT_USER} from docker group`);
  }
  const after = sh(["id", "-nG", CLIENT_USER]).stdout.trim().split(/\s+/);
  if (after.includes("docker")) {
    throw new Error(`${CLIENT_USER} is still in docker group — abort`);
  }
  log(`${CLIENT_USER} groups=${after.join(",")}`);
}

function asClient(argv, opts = {}) {
  return sh(["sudo", "-n", "-u", CLIENT_USER, "--", ...argv], opts);
}

function expectFail(label, r, patterns) {
  if (r.status === 0) {
    fail(`${label}: expected failure, got exit 0\nstdout=${r.stdout}\nstderr=${r.stderr}`);
    return;
  }
  const blob = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  log(`${label}: exit=${r.status} (ok)`);
  if (patterns?.length) {
    const hit = patterns.some((p) => (typeof p === "string" ? blob.includes(p) : p.test(blob)));
    if (!hit) fail(`${label}: missing denial signal in:\n${blob.slice(0, 800)}`);
  }
}

function expectOk(label, r) {
  if (r.status !== 0) {
    fail(`${label}: expected success, got ${r.status}\nstdout=${r.stdout}\nstderr=${r.stderr}`);
    return;
  }
  log(`${label}: ok`);
}

function volumeName() {
  const out = docker(["volume", "ls", "-q", "--filter", "name=tonacle"]).stdout.trim();
  const names = out.split("\n").filter(Boolean);
  return names.find((n) => n.includes("tonacle-data")) ?? names[0] ?? null;
}

function volumeMountpoint(name) {
  if (!name) return null;
  return docker(["volume", "inspect", name, "--format", "{{.Mountpoint}}"]).stdout.trim() || null;
}

function containerId() {
  return compose(["ps", "-q", SERVICE]).stdout.trim();
}

function sockMode() {
  const st = sh(["stat", "-c", "%a", DOCKER_SOCK]);
  return st.status === 0 ? st.stdout.trim() : null;
}

function hardenDockerSock() {
  const mode = sockMode();
  sockModeBefore = mode;
  log(`docker.sock mode before=${mode}`);
  // World-writable socket makes "not in docker group" meaningless — restrict for probes.
  if (mode === "666" || mode === "777") {
    const r = sh(["sudo", "-n", "chmod", "660", DOCKER_SOCK]);
    if (r.status !== 0) throw new Error(`chmod docker.sock failed: ${r.stderr}`);
    log(`docker.sock temporarily set to 660 for isolation probes`);
  }
}

function restoreDockerSock() {
  if (sockModeBefore === "666" || sockModeBefore === "777") {
    sh(["sudo", "-n", "chmod", sockModeBefore, DOCKER_SOCK]);
    log(`docker.sock restored to ${sockModeBefore}`);
  }
}

function main() {
  ensureClientUser();

  const keyFile = path.join(ROOT, "secrets", "master.key");
  if (!existsSync(keyFile)) throw new Error(`missing ${keyFile} — run docker-smoke first`);
  // Host key is 10001:10001 mode 0400 (smoke). Do not chmod as the runner UID.

  // 1) Cannot read master key (DAC — independent of docker.sock)
  expectFail("read master.key as client", asClient(["cat", keyFile]), [
    /Permission denied|Permission refusée|cannot open/i,
  ]);

  const vol = volumeName();
  const mp = volumeMountpoint(vol);
  log(`volume=${vol ?? "(none)"} mountpoint=${mp ?? "(unresolved)"}`);

  if (mp) {
    expectFail("list volume mountpoint as client", asClient(["ls", mp]), [
      /Permission denied|Permission refusée|cannot open|No such file/i,
    ]);
    expectFail("read health.db as client", asClient(["cat", path.join(mp, "health.db")]), [
      /Permission denied|Permission refusée|cannot open|No such file/i,
    ]);
  }

  const ctr = containerId();
  if (!ctr) throw new Error("no running tonacle container");

  try {
    hardenDockerSock();

    // 2) docker exec / docker cp / docker run -v must fail (not in docker group + sock 660)
    expectFail("docker exec as client", asClient(["docker", "exec", ctr, "true"]), [DENY_RE]);
    expectFail(
      "docker cp as client",
      asClient(["docker", "cp", `${ctr}:/data/health.db`, "/tmp/tonacle-iso-stolen.db"]),
      [DENY_RE],
    );
    if (!vol) {
      fail("could not resolve compose volume name for docker run -v probe");
    } else {
      expectFail(
        "docker run -v <volume> as client",
        asClient(["docker", "run", "--rm", "-v", `${vol}:/data:ro`, "tonacle:local", "true"]),
        [DENY_RE],
      );
    }

    expectFail(
      "docker compose exec admin as client",
      asClient([
        "docker",
        "compose",
        "-f",
        COMPOSE_FILE,
        "exec",
        "-T",
        SERVICE,
        "node",
        "dist/src/cli.js",
        "admin",
        "verify-audit",
        "--data-dir",
        "/data",
        "--master-key-file",
        "/run/secrets/master_key",
      ]),
      [DENY_RE],
    );
  } finally {
    restoreDockerSock();
  }

  // 3) tonacle admin against vault path / key as client
  const productCli = path.join(ROOT, "dist", "src", "cli.js");
  if (existsSync(productCli) && mp) {
    expectFail(
      "tonacle admin verify-audit as client on volume path",
      asClient([
        NODE_BIN,
        productCli,
        "admin",
        "verify-audit",
        "--data-dir",
        mp,
        "--master-key-file",
        keyFile,
      ]),
      [/Permission denied|Permission refusée|EACCES|cannot open|data dir not found|ENOENT/i],
    );
  }

  // 4) HTTP MCP from the client account succeeds (loopback shared; no docker needed)
  const ingestMint = compose([
    "exec",
    "-T",
    SERVICE,
    "node",
    "dist/src/cli.js",
    "admin",
    "mint-ingest-token",
    "--domain",
    "health",
    "--source",
    "iso-seed",
    "--data-dir",
    "/data",
    "--master-key-file",
    "/run/secrets/master_key",
  ]);
  if (ingestMint.status !== 0) throw new Error(`mint-ingest-token failed: ${ingestMint.stderr}`);
  const ingestToken = JSON.parse(ingestMint.stdout).token;

  // Recent Monday 00:00 UTC (absolute floor) and a short expires_at (~48h).
  const now = new Date();
  const day = now.getUTCDay();
  const daysSinceMonday = (day + 6) % 7;
  const monday = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysSinceMonday),
  );
  const notBefore = monday.toISOString().replace(/\.\d{3}Z$/, "Z");
  const expiresAt = new Date(now.getTime() + 48 * 3600_000).toISOString();
  const seedDay = new Date(monday.getTime() + 24 * 3600_000);

  for (let i = 0; i < 5; i++) {
    const occurred = new Date(seedDay.getTime() + i * 60_000).toISOString();
    const body = JSON.stringify({
      domain: "health",
      source: "iso-seed",
      sensitivity: "secret",
      occurred_at: occurred,
      metrics: { heart_rate: 60 + i },
    });
    const ing = sh([
      "curl",
      "-sS",
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
      "-X",
      "POST",
      `http://127.0.0.1:${PORT}/ingest`,
      "-H",
      `Authorization: Bearer ${ingestToken}`,
      "-H",
      "Content-Type: application/json",
      "-d",
      body,
    ]);
    if (ing.stdout.trim() !== "200") {
      throw new Error(`seed ingest ${i} failed: ${ing.stdout} ${ing.stderr}`);
    }
  }
  log(`seeded 5 points for isolation MCP probe (not_before=${notBefore})`);

  // Minimal AI-client policy: low sensitivity, recent Monday not_before, short expires_at.
  const policyB64 = Buffer.from(
    JSON.stringify({
      domains: ["health"],
      kinds: ["metric"],
      allowed_fields: ["value"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      // Health floor is secret — lowest usable max_sensitivity for the domain.
      max_sensitivity: "secret",
      granularity: "all",
      allowed_metrics: ["heart_rate"],
      not_before: notBefore,
      expires_at: expiresAt,
    }),
  ).toString("base64");
  // D1 pattern: write policy via exec -T -u 10001 … sh -c (no docker cp).
  compose([
    "exec",
    "-T",
    "-u",
    UID,
    SERVICE,
    "sh",
    "-c",
    `printf '%s' '${policyB64}' | base64 -d > /tmp/policy.json && chmod 600 /tmp/policy.json`,
  ]);
  const mint = compose([
    "exec",
    "-T",
    "-u",
    UID,
    SERVICE,
    "node",
    "dist/src/cli.js",
    "admin",
    "mint-mcp-token",
    "--policy-file",
    "/tmp/policy.json",
    "--data-dir",
    "/data",
    "--master-key-file",
    "/run/secrets/master_key",
  ]);
  if (mint.status !== 0) throw new Error(`mint-mcp-token failed: ${mint.stderr}`);
  const { token } = JSON.parse(mint.stdout);
  log("minted MCP token for isolation probe");

  const probeFile = "/tmp/tonacle-iso-mcp-probe.js";
  writeFileSync(
    probeFile,
    `
const http = require("node:http");
const token = process.env.TONACLE_ISO_TOKEN;
const body = JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: { name: "health_aggregate", arguments: { metric: "heart_rate" } }
});
const req = http.request({
  host: "127.0.0.1", port: ${PORT}, path: "/mcp", method: "POST",
  headers: {
    authorization: "Bearer " + token,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "content-length": Buffer.byteLength(body),
  },
}, (res) => {
  let d = "";
  res.on("data", (c) => d += c);
  res.on("end", () => {
    process.stdout.write(d);
    process.exit(res.statusCode === 200 && d.includes('"count"') ? 0 : 2);
  });
});
req.on("error", (e) => { console.error(e); process.exit(3); });
req.end(body);
`,
    { mode: 0o644 },
  );
  chmodSync(probeFile, 0o644);
  const mcpAsClient = asClient(["env", `TONACLE_ISO_TOKEN=${token}`, NODE_BIN, probeFile]);
  expectOk("MCP aggregate as client over 127.0.0.1", mcpAsClient);
  if (!(mcpAsClient.stdout ?? "").includes('"count"')) {
    fail(`MCP response missing count: ${mcpAsClient.stdout}`);
  }

  if (failed) {
    log("ISOLATION FAILED");
    process.exit(1);
  }
  log("ISOLATION OK");
}

try {
  main();
} catch (err) {
  restoreDockerSock();
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : err}\n`);
  process.exit(1);
}
