import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { VaultMutations } from "./types.js";
import {
  diagnoseFixtureAuditChain,
  FixtureAuditStateDesyncError,
  resetAuditWithArchive,
  seedRuntimeAuditExpect,
  verifyAuditChain,
  verifyFixtureResetArchives,
} from "./audit-log.js";
import {
  ingest,
  loadVault,
  mintIngest,
  mintMcp,
  revoke,
  rotateMcp,
} from "./ops.js";
import { importAppleHealth } from "./apple-health.js";
import { importCsv } from "./csv-week.js";
import { handleMcpHttp } from "./mcp-http.js";
import { parseFixtureMqttConfig, startFixtureMqttBridge } from "./mqtt-bridge.js";
import {
  acquireServeLock,
  tryAcquireExclusiveServeLock,
  type HeldServeLock,
} from "./serve-lock.js";
import {
  CLOSED_DOMAINS,
  DATA_FILES,
  type Domain,
  type McpTokenPolicy,
} from "../../../lib/contract.js";
import { TEST_MASTER_PASSPHRASE } from "../../../lib/contract.js";

const REQUIRED_FIXTURE_FILES = [
  ...CLOSED_DOMAINS.map((d) => DATA_FILES[d]),
  DATA_FILES.audit,
  "meta.db",
] as const;

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function vaultFilePresent(
  filePath: string,
  mutations: VaultMutations = {},
): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const st = mutations.followVaultSymlinks
      ? statSync(filePath)
      : lstatSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function missingFixtureVaultFiles(
  dataDir: string,
  mutations: VaultMutations = {},
): string[] {
  return REQUIRED_FIXTURE_FILES.filter(
    (name) => !vaultFilePresent(path.join(dataDir, name), mutations),
  );
}

function fixtureVaultTouched(dataDir: string): boolean {
  return REQUIRED_FIXTURE_FILES.some((name) => existsSync(path.join(dataDir, name)));
}

function fixtureVaultComplete(
  dataDir: string,
  mutations: VaultMutations = {},
): boolean {
  return missingFixtureVaultFiles(dataDir, mutations).length === 0;
}

function auditMissingOnlyForReset(
  dataDir: string,
  mutations: VaultMutations,
): boolean {
  if (mutations.refuseMissingAuditReset) return false;
  const missing = missingFixtureVaultFiles(dataDir, mutations);
  return missing.length === 1 && missing[0] === DATA_FILES.audit;
}

type LifeResource = { name: string; release: () => void | Promise<void> };

function isTrustedContainerMarker(markerPath: string): boolean {
  try {
    const st = lstatSync(markerPath);
    return st.isFile() && st.uid === 0;
  } catch {
    return false;
  }
}

function detectInContainer(mutations: VaultMutations): boolean {
  if (mutations.trustEnvContainer) {
    const flag = process.env["TONACLE_IN_CONTAINER"];
    if (flag === "1" || flag === "true") return true;
  }
  return (
    isTrustedContainerMarker("/.dockerenv") ||
    isTrustedContainerMarker("/run/.containerenv")
  );
}

function assertFixtureHttpBind(
  bind: string,
  publicPortFlag: string | undefined,
  containerBindAny: boolean,
  mutations: VaultMutations,
): void {
  if (bind === "127.0.0.1" || bind === "::1") return;
  if (bind === "::") {
    throw new Error(
      "--http-bind :: is refused; use 127.0.0.1, ::1, or (in a container) 0.0.0.0 with --container-bind-any",
    );
  }
  if (bind !== "0.0.0.0") {
    throw new Error(
      "--http-bind must be 127.0.0.1 or ::1 (0.0.0.0 requires --container-bind-any inside a container)",
    );
  }
  if (!containerBindAny) {
    throw new Error(
      "--http-bind 0.0.0.0 requires --container-bind-any (container image CMD only)",
    );
  }
  if (!mutations.skipContainerDetect && !detectInContainer(mutations)) {
    throw new Error(
      "--http-bind 0.0.0.0 with --container-bind-any is refused outside a container",
    );
  }
  if (publicPortFlag === undefined) {
    throw new Error("--public-port is required when --http-bind is 0.0.0.0");
  }
}

function createLife() {
  const stack: LifeResource[] = [];
  return {
    push(resource: LifeResource) {
      stack.push(resource);
    },
    async stop() {
      while (stack.length > 0) {
        const top = stack.pop();
        if (top === undefined) break;
        try {
          await top.release();
        } catch {
          // keep unwinding
        }
      }
    },
  };
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  return argv[i + 1];
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(name);
}

function readFixtureMqttConfigFile(file: string): string {
  // O_NOFOLLOW only protects the final path element (same as product).
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code =
      err !== null && typeof err === "object" && "code" in err
        ? (err as { code?: unknown }).code
        : undefined;
    if (code === "EACCES") throw new Error("mqtt config not readable");
    if (code === "ELOOP") {
      throw new Error("mqtt config must be a regular file (symlinks refused)");
    }
    throw new Error("mqtt config must be a regular file (symlinks refused)");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error("mqtt config must be a regular file (symlinks refused)");
    }
    if ((st.mode & 0o077) !== 0) {
      throw new Error("mqtt config file mode must deny group/other (e.g. 0600)");
    }
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid) {
      throw new Error("mqtt config file must be owned by the current user");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function rejectForbiddenKeyArgs(argv: string[]): void {
  if (argv.includes("--master-key")) {
    throw new Error("refusing --master-key; use --master-key-file, --master-key-fd, or --master-key-stdin");
  }
}

function rejectForbiddenKeyEnv(): void {
  if (process.env["TONACLE_MASTER_KEY"] || process.env["MASTER_KEY"]) {
    throw new Error("refusing master key via environment variables");
  }
}

function readMasterKey(argv: string[]): string {
  rejectForbiddenKeyArgs(argv);
  rejectForbiddenKeyEnv();
  const fileIdx = argv.indexOf("--master-key-file");
  if (fileIdx !== -1) {
    const p = argv[fileIdx + 1];
    if (!p) throw new Error("missing --master-key-file path");
    return readFileSync(p, "utf8").trim();
  }
  const fdIdx = argv.indexOf("--master-key-fd");
  if (fdIdx !== -1) {
    const fdRaw = argv[fdIdx + 1];
    if (!fdRaw) throw new Error("missing --master-key-fd");
    const fd = Number(fdRaw);
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, null);
    return buf.subarray(0, n).toString("utf8").trim();
  }
  if (hasFlag(argv, "--master-key-stdin")) {
    return readFileSync(0, "utf8").trim();
  }
  throw new Error("master key required via --master-key-file, --master-key-fd, or --master-key-stdin");
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function runVaultCli(mutations: VaultMutations = {}): void {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const run = async () => {
    if (cmd === "serve") {
      await cmdServe(argv.slice(1), mutations);
      return;
    }
    if (cmd === "admin") {
      await cmdAdmin(argv.slice(1), mutations);
      return;
    }
    process.stderr.write("usage: tonacle <serve|admin> ...\n");
    process.exit(2);
  };
  run().then(
    () => undefined,
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`${msg}\n`);
      // Never echo master passphrase
      if (msg.includes(TEST_MASTER_PASSPHRASE)) {
        process.stderr.write("internal error\n");
      }
      process.exit(1);
    },
  );
}

async function cmdServe(argv: string[], mutations: VaultMutations): Promise<void> {
  const dataDir = flag(argv, "--data-dir");
  const bind =
    flag(argv, "--http-bind") ?? flag(argv, "--http-host") ?? "127.0.0.1";
  const port = Number(flag(argv, "--http-port") ?? "0");
  const publicPortFlag = flag(argv, "--public-port");
  const containerBindAny =
    argv.includes("--container-bind-any") ||
    flag(argv, "--container-bind-any") === "true";
  const readyFile = flag(argv, "--ready-file");
  const mqttConfigPath = flag(argv, "--mqtt-config");
  if (!dataDir || !readyFile) throw new Error("serve requires --data-dir and --ready-file");
  assertFixtureHttpBind(bind, publicPortFlag, containerBindAny, mutations);

  const life = createLife();
  let serveLock: HeldServeLock | undefined = await acquireServeLock(dataDir);
  life.push({
    name: "flock",
    release: () => {
      const releasing = serveLock?.release();
      serveLock = undefined;
      return releasing;
    },
  });

  const master = readMasterKey(argv);
  if (fixtureVaultTouched(dataDir) && !fixtureVaultComplete(dataDir, mutations)) {
    throw new Error(
      `incomplete vault in ${shellSingleQuote(dataDir)}; missing: ${missingFixtureVaultFiles(dataDir, mutations).join(", ")}`,
    );
  }
  const vp = loadVault(dataDir, master, mutations);
  seedRuntimeAuditExpect(vp);
  if (!mutations.skipAuditOpenAuthenticCheck) {
    const diagnosis = diagnoseFixtureAuditChain(vp);
    if (!diagnosis.ok) {
      const indexPart =
        diagnosis.reason === "chain_broken"
          ? ` (first broken index: ${diagnosis.first_broken_index})`
          : "";
      const dirArg = mutations.unquotedAuditChainDataDir
        ? dataDir
        : shellSingleQuote(dataDir);
      throw new Error(
        [
          `audit chain is not authentic${indexPart}.`,
          "Copy the data directory before any recovery action.",
          "Restore a cold backup of the data directory.",
          "If none is available, run:",
          `tonacle admin reset-audit --acknowledge-loss --data-dir ${dirArg} --master-key-file <key>.`,
          "That command archives the broken audit journal as audit.db.broken-<timestamp> and starts a new chain; domain data is preserved.",
        ].join(" "),
      );
    }
  }
  if (!mutations.skipResetArchiveHashVerify) {
    verifyFixtureResetArchives(vp);
  }
  life.push({
    name: "vault",
    release: () => undefined,
  });

  let mqttStop: (() => Promise<void>) | undefined;
  let stopping = false;
  const httpHolder: { server?: ReturnType<typeof createServer> } = {};
  const shutdown = (exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    const exitSoon = () => {
      setTimeout(() => process.exit(exitCode), 5_000);
    };
    if (mutations.serveReleaseFlockFirst) {
      // Mutant: free the flock before MQTT/HTTP teardown.
      // No product/fixture env delay — F5 slows MQTT via the broker proxy.
      const mutantStop = async () => {
        await serveLock?.release();
        serveLock = undefined;
        if (mqttStop) {
          try {
            await mqttStop();
          } catch {
            // ignore
          }
        }
        await new Promise<void>((resolve) => {
          httpHolder.server?.close(() => resolve());
        });
        process.exit(exitCode);
      };
      mutantStop().then(
        () => undefined,
        () => {
          process.exit(exitCode);
        },
      );
      exitSoon();
      return;
    }
    life.stop().then(
      () => {
        process.exit(exitCode);
      },
      () => {
        process.exit(exitCode);
      },
    );
    exitSoon();
  };

  if (mqttConfigPath) {
    const cfg = parseFixtureMqttConfig(readFixtureMqttConfigFile(mqttConfigPath), mutations);
    const bridge = startFixtureMqttBridge(vp, cfg, mutations, {
      onAuditDesync: () => shutdown(1),
    });
    mqttStop = () => bridge.stop();
    life.push({
      name: "mqtt",
      release: async () => {
        if (mqttStop) await mqttStop();
      },
    });
  }

  let authorities: string[] = [];

  const server = createServer((req, res) => {
    const handle = async () => {
      const url = req.url ?? "/";
      const authority = req.headers.host;
      // Mutant acceptAnyHost: skip Host only; Origin allowlist always enforced.
      if (
        !mutations.acceptAnyHost &&
        (!authority || !authorities.includes(authority.toLowerCase()))
      ) {
        writeJson(res, 403, { error: { code: "FORBIDDEN" } });
        return;
      }
      const origin = req.headers.origin;
      if (
        origin !== undefined &&
        !authorities.some((a) => origin === `http://${a}`)
      ) {
        writeJson(res, 403, { error: { code: "FORBIDDEN" } });
        return;
      }
      if (req.method === "POST" && url.startsWith("/ingest")) {
        const raw = await readBody(req);
        const auth = req.headers.authorization ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        const event = JSON.parse(raw) as Parameters<typeof ingest>[2];
        const out = ingest(vp, token, event);
        if (out.retryAfterSec !== undefined) {
          res.setHeader("Retry-After", String(out.retryAfterSec));
        }
        writeJson(res, out.status, out.body);
        return;
      }
      if (url.startsWith("/mcp")) {
        if (req.method === "GET") {
          res.writeHead(405).end();
          return;
        }
        const raw = await readBody(req);
        let body: unknown = undefined;
        if (raw.length > 0) body = JSON.parse(raw);
        await handleMcpHttp(vp, req, res, body);
        return;
      }
      writeJson(res, 404, { error: { code: "NOT_FOUND" } });
    };
    handle().then(
      () => undefined,
      (err: unknown) => {
        const desync = err instanceof FixtureAuditStateDesyncError;
        const msg = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          writeJson(
            res,
            500,
            desync
              ? { error: { code: "INTERNAL" } }
              : { error: { code: "INTERNAL", message: "error" } },
          );
        } else res.end();
        process.stderr.write(
          `${desync ? msg : `request error: ${msg.includes(TEST_MASTER_PASSPHRASE) ? "redacted" : msg}`}\n`,
        );
        // Stop after the 500 is written so clients observe status 500.
        if (desync) setImmediate(() => shutdown(1));
      },
    );
  });
  httpHolder.server = server;

  await new Promise<void>((resolve) => {
    server.listen(port, bind, () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("bind failed");
  const authorityPort =
    publicPortFlag !== undefined ? Number(publicPortFlag) : addr.port;
  authorities = [`127.0.0.1:${authorityPort}`, `localhost:${authorityPort}`];
  const baseUrl = `http://127.0.0.1:${authorityPort}`;
  mkdirSync(path.dirname(readyFile), { recursive: true });
  writeFileSync(
    readyFile,
    `${JSON.stringify({ port: addr.port, publicPort: authorityPort, baseUrl })}\n`,
  );
  life.push({
    name: "http",
    release: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  });

  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
}

async function cmdAdmin(argv: string[], mutations: VaultMutations): Promise<void> {
  const sub = argv[0];
  if (!sub) throw new Error("admin subcommand required");
  const rest = argv.slice(1);
  const dataDir = flag(rest, "--data-dir");
  if (!dataDir) throw new Error("--data-dir required");
  if (!existsSync(dataDir)) throw new Error("data dir not found");
  if (!mutations.adminCreatesMissingVault) {
    if (!fixtureVaultTouched(dataDir)) {
      throw new Error(
        `no vault in ${shellSingleQuote(dataDir)}; create one with tonacle serve --data-dir ${shellSingleQuote(dataDir)}`,
      );
    }
    if (
      !fixtureVaultComplete(dataDir, mutations) &&
      !(sub === "reset-audit" && auditMissingOnlyForReset(dataDir, mutations))
    ) {
      throw new Error(
        `incomplete vault in ${shellSingleQuote(dataDir)}; missing: ${missingFixtureVaultFiles(dataDir, mutations).join(", ")}`,
      );
    }
  }

  if (sub === "reset-audit") {
    if (!hasFlag(rest, "--acknowledge-loss")) {
      throw new Error("reset-audit requires --acknowledge-loss");
    }
    const lock = await tryAcquireExclusiveServeLock(dataDir);
    if (lock === undefined) {
      throw new Error("refuse reset-audit while serve is running");
    }
    try {
      const master = readMasterKey(rest);
      const vp = loadVault(dataDir, master, mutations);
      const result = resetAuditWithArchive(vp);
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } finally {
      await lock.release();
    }
    return;
  }

  const master = readMasterKey(rest);
  const vp = loadVault(dataDir, master, mutations);

  if (sub === "mint-mcp-token") {
    const policyFile = flag(rest, "--policy-file");
    if (!policyFile) throw new Error("--policy-file required");
    const policy = JSON.parse(readFileSync(policyFile, "utf8")) as McpTokenPolicy;
    const rec = mintMcp(vp, policy, {
      acceptSlidingOnAll: vp.mutations.acceptSlidingOnAll === true,
      ignoreMaxMcpTtl: vp.mutations.ignoreMaxMcpTtl === true,
    });
    process.stdout.write(`${JSON.stringify({ token: rec.token, token_id: rec.token_id })}\n`);
    return;
  }
  if (sub === "mint-ingest-token") {
    const domain = flag(rest, "--domain");
    const source = flag(rest, "--source");
    if (!domain || !source) throw new Error("--domain and --source required");
    const rec = mintIngest(vp, domain, source);
    process.stdout.write(`${JSON.stringify({ token: rec.token, token_id: rec.token_id })}\n`);
    return;
  }
  if (sub === "rotate-token") {
    const tokenId = flag(rest, "--token-id");
    const policyFile = flag(rest, "--policy-file");
    if (!tokenId || !policyFile) throw new Error("--token-id and --policy-file required");
    const policy = JSON.parse(readFileSync(policyFile, "utf8")) as McpTokenPolicy;
    const rec = rotateMcp(vp, tokenId, policy, {
      revokeOutsideTxn: vp.mutations.revokeOutsideTxn === true,
      allowWiden: hasFlag(rest, "--allow-widen"),
      allowWidenWithoutFlag: vp.mutations.allowWidenWithoutFlag === true,
      ignoreMinBucketWiden: vp.mutations.ignoreMinBucketWiden === true,
      ignoreExpiresWiden: vp.mutations.ignoreExpiresWiden === true,
      auditWidenWithoutDiff: vp.mutations.auditWidenWithoutDiff === true,
      ignoreMaxMcpTtl: vp.mutations.ignoreMaxMcpTtl === true,
    });
    process.stdout.write(`${JSON.stringify({ token: rec.token, token_id: rec.token_id })}\n`);
    return;
  }
  if (sub === "revoke-token") {
    const tokenId = flag(rest, "--token-id");
    if (!tokenId) throw new Error("--token-id required");
    revoke(vp, tokenId);
    process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
    return;
  }
  if (sub === "verify-audit") {
    try {
      verifyFixtureResetArchives(vp);
    } catch {
      process.stdout.write(`${JSON.stringify({ ok: false, reason: "chain_broken" })}\n`);
      process.exit(1);
    }
    const result = verifyAuditChain(vp);
    if (result.ok) {
      process.stdout.write(`${JSON.stringify({ ok: true, entries: result.entries })}\n`);
      return;
    }
    process.stdout.write(`${JSON.stringify({ ok: false, reason: "chain_broken" })}\n`);
    process.exit(1);
  }
  if (sub === "import-csv") {
    const arg = (name: string) => flag(rest, name) ?? "";
    const result = importCsv(vp, arg("--domain") as Domain, arg("--source"), arg("--sensitivity"), arg("--file"));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (sub === "import-apple-health") {
    if (flag(rest, "--source") !== undefined || rest.includes("--source")) {
      throw new Error("import-apple-health does not accept --source");
    }
    const fileFlag = flag(rest, "--file");
    const taken = new Set<string>();
    for (const name of ["--data-dir", "--master-key-file", "--master-key-fd", "--file"]) {
      const v = flag(rest, name);
      if (v !== undefined) taken.add(v);
    }
    const positional = [...rest].reverse().find((a) => !a.startsWith("--") && !taken.has(a));
    const file = positional ?? fileFlag;
    if (!file) throw new Error("import-apple-health requires an export path");
    const result = importAppleHealth(
      vp,
      file,
      {
        skipPersistAppleHealth: vp.mutations.skipPersistAppleHealth === true,
        skipAppleHealthDedupe: vp.mutations.skipAppleHealthDedupe === true,
        rankWearablesBelowPhone: vp.mutations.rankWearablesBelowPhone === true,
        replaceAnyAppleHealthMetric: vp.mutations.replaceAnyAppleHealthMetric === true,
        replaceWithoutDerivedOrigin: vp.mutations.replaceWithoutDerivedOrigin === true,
        appleHealthReplaceAuditAfterCommit:
          vp.mutations.appleHealthReplaceAuditAfterCommit === true,
        ignoreExportDateTagCase: vp.mutations.ignoreExportDateTagCase === true,
        plainFutureExportDateMessage: vp.mutations.plainFutureExportDateMessage === true,
      },
      { allowOlderExport: rest.includes("--allow-older-export") },
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  throw new Error(`unknown admin subcommand ${sub}`);
}
