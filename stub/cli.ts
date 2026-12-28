#!/usr/bin/env node
/**
 * Minimal stub binary. Exists so the harness can launch a process.
 * Intentionally non-conformant: positive witnesses keep scenarios red under test.fails.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";

type Json = Record<string, unknown>;

function usage(): never {
  process.stderr.write("usage: tonacle <serve|admin> ... (stub — not a real vault)\n");
  process.exit(2);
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
  if (argv.includes("--master-key-fd") || argv.includes("--master-key-stdin")) {
    // Stub deliberately does not implement fd/stdin success paths so B7 stays red
    // until a conformant binary is under test.
    throw new Error("stub does not implement --master-key-fd/--master-key-stdin");
  }
  throw new Error(
    "master key required via --master-key-file, --master-key-fd, or --master-key-stdin",
  );
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  return argv[i + 1];
}

function writeJson(res: ServerResponse, status: number, body: Json): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function ensureDataDir(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
  for (const name of ["health.db", "finance.db", "home.db", "docs.db", "audit.db"]) {
    const p = path.join(dataDir, name);
    if (!existsSync(p)) {
      writeFileSync(p, Buffer.from(`tonacle-stub-placeholder:${name}\n`));
    }
  }
}

async function cmdServe(argv: string[]): Promise<void> {
  const dataDir = flag(argv, "--data-dir");
  const host = flag(argv, "--http-host") ?? "127.0.0.1";
  const port = Number(flag(argv, "--http-port") ?? "0");
  const readyFile = flag(argv, "--ready-file");
  if (!dataDir || !readyFile) {
    throw new Error("serve requires --data-dir and --ready-file");
  }
  void readMasterKey(argv);
  ensureDataDir(dataDir);

  const server = createServer((req, res) => {
    void handleHttp(req, res);
  });

  await new Promise<void>((resolve) => {
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("failed to bind http server");
  }
  const baseUrl = `http://${host}:${addr.port}`;
  writeFileSync(readyFile, `${JSON.stringify({ port: addr.port, baseUrl })}\n`);

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url ?? "/";
  if (req.method === "POST" && url.startsWith("/ingest")) {
    await readBody(req);
    writeJson(res, 403, {
      error: { code: "PERMISSION_DENIED", message: "PERMISSION_DENIED" },
    });
    return;
  }
  if (url.startsWith("/mcp")) {
    writeJson(res, 501, {
      error: { code: "NOT_IMPLEMENTED", message: "stub mcp" },
    });
    return;
  }
  writeJson(res, 404, { error: { code: "NOT_FOUND", message: "not found" } });
}

function cmdAdmin(argv: string[]): void {
  const sub = argv[0];
  if (!sub) usage();
  const rest = argv.slice(1);
  const dataDir = flag(rest, "--data-dir");
  if (!dataDir) throw new Error("--data-dir required");
  void readMasterKey(rest);
  ensureDataDir(dataDir);

  if (sub === "mint-mcp-token") {
    process.stdout.write(
      `${JSON.stringify({
        token: "mcp_stub_token_NOT_A_REAL_SECRET_aaa",
        token_id: "mcp_stub_id_1",
      })}\n`,
    );
    return;
  }
  if (sub === "mint-ingest-token") {
    process.stdout.write(
      `${JSON.stringify({
        token: "ingest_stub_token_NOT_A_REAL_SECRET_bbb",
        token_id: "ingest_stub_id_1",
      })}\n`,
    );
    return;
  }
  if (sub === "revoke-token") {
    process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
    return;
  }
  if (sub === "verify-audit") {
    process.stdout.write(`${JSON.stringify({ ok: false, reason: "chain_broken" })}\n`);
    process.exitCode = 1;
    return;
  }
  if (sub === "harness-audit-mutate") {
    process.stdout.write(`${JSON.stringify({ ok: false, reason: "stub" })}\n`);
    process.exitCode = 1;
    return;
  }
  usage();
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (cmd === "serve") {
    await cmdServe(argv.slice(1));
    return;
  }
  if (cmd === "admin") {
    cmdAdmin(argv.slice(1));
    return;
  }
  usage();
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${msg}\n`);
  process.exit(1);
});
