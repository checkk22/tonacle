#!/usr/bin/env node
import { parseMasterKeySource, resolveMasterKey } from "./keys/master.js";
import { startHttpServer } from "./server/http.js";
import { assertLoopbackHost } from "./server/loopback.js";
import { openVault } from "./vault.js";

function usage(): never {
  process.stderr.write("usage: tonacle <serve|admin> ...\n");
  process.exit(2);
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  return argv[i + 1];
}

function hasJson(argv: string[]): boolean {
  return argv.includes("--json");
}

async function cmdServe(argv: string[]): Promise<void> {
  const dataDir = flag(argv, "--data-dir");
  const host = flag(argv, "--http-host") ?? "127.0.0.1";
  const port = Number(flag(argv, "--http-port") ?? "0");
  const readyFile = flag(argv, "--ready-file");
  if (!dataDir || !readyFile) {
    throw new Error("serve requires --data-dir and --ready-file");
  }
  assertLoopbackHost(host);
  const master = resolveMasterKey(parseMasterKeySource(argv));
  const vault = openVault(dataDir, master);
  const http = await startHttpServer({ vault, host, port, readyFile });

  const shutdown = () => {
    void http.close().then(() => {
      vault.close();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

function cmdAdmin(argv: string[]): void {
  const sub = argv[0];
  if (!sub) usage();
  const rest = argv.slice(1);
  const dataDir = flag(rest, "--data-dir");
  if (!dataDir) throw new Error("--data-dir required");
  const master = resolveMasterKey(parseMasterKeySource(rest));
  const vault = openVault(dataDir, master);
  try {
    if (sub === "mint-mcp-token") {
      const policyFile = flag(rest, "--policy-file");
      if (!policyFile) throw new Error("--policy-file required");
      const rec = vault.mintMcp(policyFile);
      process.stdout.write(
        `${JSON.stringify({ token: rec.token, token_id: rec.token_id })}\n`,
      );
      return;
    }
    if (sub === "mint-ingest-token") {
      const domain = flag(rest, "--domain");
      const source = flag(rest, "--source");
      if (!domain || !source) throw new Error("--domain and --source required");
      const rec = vault.mintIngest(domain, source);
      process.stdout.write(
        `${JSON.stringify({ token: rec.token, token_id: rec.token_id })}\n`,
      );
      return;
    }
    if (sub === "revoke-token") {
      const tokenId = flag(rest, "--token-id");
      if (!tokenId) throw new Error("--token-id required");
      vault.revoke(tokenId);
      process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
      return;
    }
    if (sub === "verify-audit") {
      const result = vault.verifyAudit();
      if (result.ok) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, entries: result.entries })}\n`,
        );
        return;
      }
      process.stdout.write(
        `${JSON.stringify({ ok: false, reason: "chain_broken" })}\n`,
      );
      process.exitCode = 1;
      return;
    }
    usage();
  } finally {
    vault.close();
  }
  void hasJson;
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
