import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, watchFile, unwatchFile, existsSync } from "node:fs";
import { tonacleCommand } from "./bin.js";

export type RunningServer = {
  baseUrl: string;
  port: number;
  process: ChildProcess;
  stdout: string;
  stderr: string;
  stop: () => Promise<void>;
};

export async function startServer(opts: {
  dataDir: string;
  masterKeyFile: string;
  readyFile: string;
  host?: string;
}): Promise<RunningServer> {
  const host = opts.host ?? "127.0.0.1";
  const { command, args } = tonacleCommand([
    "serve",
    "--data-dir",
    opts.dataDir,
    "--master-key-file",
    opts.masterKeyFile,
    "--http-host",
    host,
    "--http-port",
    "0",
    "--ready-file",
    opts.readyFile,
  ]);

  // Refuse master key leakage via argv: ensure passphrase itself is never an arg.
  for (const a of args) {
    if (a.includes("test-master-passphrase") || a.includes("NOT-FOR-PRODUCTION")) {
      throw new Error("Harness invariant broken: master passphrase appeared in argv");
    }
  }

  const child = spawn(command, args, {
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c: Buffer) => {
    stdout += c.toString("utf8");
  });
  child.stderr.on("data", (c: Buffer) => {
    stderr += c.toString("utf8");
  });

  const ready = await waitForReadyFile(opts.readyFile, child, 20_000);
  return {
    baseUrl: ready.baseUrl,
    port: ready.port,
    process: child,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3_000);
        child.on("close", () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };
}

async function waitForReadyFile(
  readyFile: string,
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ port: number; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const onExit = (code: number | null) => {
      cleanup();
      reject(
        new Error(
          `server exited before ready (code=${code}). stderr will be inspected by canaries.`,
        ),
      );
    };

    const tryRead = () => {
      if (!existsSync(readyFile)) return;
      try {
        const raw = readFileSync(readyFile, "utf8");
        const parsed = JSON.parse(raw) as { port: number; baseUrl: string };
        if (typeof parsed.port === "number" && typeof parsed.baseUrl === "string") {
          cleanup();
          resolve(parsed);
        }
      } catch {
        // partial write
      }
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`ready-file not written within ${timeoutMs}ms`));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      unwatchFile(readyFile);
      child.off("exit", onExit);
    };

    child.on("exit", onExit);
    watchFile(readyFile, { interval: 50 }, tryRead);
    tryRead();
  });
}
