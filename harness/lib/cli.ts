import { spawn } from "node:child_process";
import { tonacleCommand } from "./bin.js";

export type CliResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  argv: string[];
};

export async function runTonacle(
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeoutMs?: number;
    /** Replace process.env entirely (minus PATH etc.) when testing forbidden env keys. */
    envReplace?: NodeJS.ProcessEnv;
    /** Override TONACLE_BIN for this invocation only. */
    bin?: string;
  } = {},
): Promise<CliResult> {
  const { command, args: finalArgs } = tonacleCommand(args, options.bin);
  const env = options.envReplace
    ? options.envReplace
    : { ...process.env, ...options.env };
  const child = spawn(command, finalArgs, {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on("data", (c: Buffer) => stdoutChunks.push(c));
  child.stderr.on("data", (c: Buffer) => stderrChunks.push(c));

  if (options.input !== undefined) {
    child.stdin.write(options.input);
  }
  child.stdin.end();

  const timeoutMs = options.timeoutMs ?? 30_000;
  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`tonacle timed out after ${timeoutMs}ms: ${finalArgs.join(" ")}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });

  return {
    code,
    stdout: Buffer.concat(stdoutChunks).toString("utf8"),
    stderr: Buffer.concat(stderrChunks).toString("utf8"),
    argv: finalArgs,
  };
}

export async function mintMcpToken(opts: {
  dataDir: string;
  masterKeyFile: string;
  policyFile: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ token: string; token_id: string; raw: CliResult }> {
  const result = await runTonacle(
    [
      "admin",
      "mint-mcp-token",
      "--data-dir",
      opts.dataDir,
      "--master-key-file",
      opts.masterKeyFile,
      "--policy-file",
      opts.policyFile,
      "--json",
    ],
    opts.env !== undefined ? { env: opts.env } : {},
  );
  if (result.code !== 0) {
    throw new Error(`mint-mcp-token failed (${result.code}): ${result.stderr || result.stdout}`);
  }
  const parsed = JSON.parse(result.stdout) as { token: string; token_id: string };
  return { token: parsed.token, token_id: parsed.token_id, raw: result };
}

export async function revokeToken(opts: {
  dataDir: string;
  masterKeyFile: string;
  tokenId: string;
}): Promise<CliResult> {
  return runTonacle([
    "admin",
    "revoke-token",
    "--data-dir",
    opts.dataDir,
    "--master-key-file",
    opts.masterKeyFile,
    "--token-id",
    opts.tokenId,
    "--json",
  ]);
}

export async function rotateToken(opts: {
  dataDir: string;
  masterKeyFile: string;
  tokenId: string;
  policyFile: string;
  allowWiden?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<{ token: string; token_id: string; raw: CliResult }> {
  const args = [
    "admin",
    "rotate-token",
    "--data-dir",
    opts.dataDir,
    "--master-key-file",
    opts.masterKeyFile,
    "--token-id",
    opts.tokenId,
    "--policy-file",
    opts.policyFile,
    "--json",
  ];
  if (opts.allowWiden === true) args.push("--allow-widen");
  const result = await runTonacle(
    args,
    opts.env !== undefined ? { env: opts.env } : {},
  );
  if (result.code !== 0) {
    throw new Error(`rotate-token failed (${result.code}): ${result.stderr || result.stdout}`);
  }
  const parsed = JSON.parse(result.stdout) as { token: string; token_id: string };
  return { token: parsed.token, token_id: parsed.token_id, raw: result };
}

export async function mintIngestToken(opts: {
  dataDir: string;
  masterKeyFile: string;
  domain: string;
  source: string;
}): Promise<{ token: string; token_id: string; raw: CliResult }> {
  const result = await runTonacle([
    "admin",
    "mint-ingest-token",
    "--data-dir",
    opts.dataDir,
    "--master-key-file",
    opts.masterKeyFile,
    "--domain",
    opts.domain,
    "--source",
    opts.source,
    "--json",
  ]);
  if (result.code !== 0) {
    throw new Error(`mint-ingest-token failed (${result.code}): ${result.stderr || result.stdout}`);
  }
  const parsed = JSON.parse(result.stdout) as { token: string; token_id: string };
  return { token: parsed.token, token_id: parsed.token_id, raw: result };
}

export async function verifyAudit(opts: {
  dataDir: string;
  masterKeyFile: string;
}): Promise<CliResult> {
  return runTonacle([
    "admin",
    "verify-audit",
    "--data-dir",
    opts.dataDir,
    "--master-key-file",
    opts.masterKeyFile,
    "--json",
  ]);
}
