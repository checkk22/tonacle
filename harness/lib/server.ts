import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, watchFile, unwatchFile, existsSync } from "node:fs";
import { tonacleCommand } from "./bin.js";
import { tryParseJson } from "./outcome.js";

export type RunningServer = {
  baseUrl: string;
  port: number;
  process: ChildProcess;
  stdout: string;
  stderr: string;
  stop: () => Promise<void>;
};

export type MasterKeyMode =
  | { type: "file" }
  | { type: "fd"; fd: number }
  | { type: "stdin"; passphrase: string };

export async function startServer(opts: {
  dataDir: string;
  masterKeyFile: string;
  readyFile: string;
  /** Product `--http-bind` (default 127.0.0.1). */
  bind?: string;
  /** Product `--http-port` (default 0 = ephemeral). */
  listenPort?: number;
  /** Product `--public-port` (required when bind is 0.0.0.0). */
  publicPort?: number;
  /** Product `--container-bind-any` (0.0.0.0 only, with container detection). */
  containerBindAny?: boolean;
  masterKeyMode?: MasterKeyMode;
  mqttConfigFile?: string;
  /**
   * Extra env for the serve child (e.g. LD_PRELOAD/FAKETIME, forbidden
   * master-key refusal tests, or fixture-only TONACLE_TEST_DELAY_MQTT_STOP_MS).
   * Product binaries never read TONACLE_TEST_*.
   */
  env?: NodeJS.ProcessEnv;
  /** Override TONACLE_BIN for this serve only (e.g. mqtt-stop-delay fixture). */
  bin?: string;
}): Promise<RunningServer> {
  const bind = opts.bind ?? "127.0.0.1";
  const listenPort = opts.listenPort ?? 0;
  const mode = opts.masterKeyMode ?? { type: "file" };

  const serveArgs = [
    "serve",
    "--data-dir",
    opts.dataDir,
    "--http-bind",
    bind,
    "--http-port",
    String(listenPort),
    "--ready-file",
    opts.readyFile,
  ];
  if (opts.publicPort !== undefined) {
    serveArgs.push("--public-port", String(opts.publicPort));
  }
  if (opts.containerBindAny) {
    serveArgs.push("--container-bind-any");
  }
  if (opts.mqttConfigFile !== undefined) {
    serveArgs.push("--mqtt-config", opts.mqttConfigFile);
  }

  let stdinPayload: string | undefined;
  if (mode.type === "file") {
    serveArgs.push("--master-key-file", opts.masterKeyFile);
  } else if (mode.type === "fd") {
    serveArgs.push("--master-key-fd", String(mode.fd));
  } else {
    serveArgs.push("--master-key-stdin");
    stdinPayload = `${mode.passphrase}\n`;
  }

  const { command, args } = tonacleCommand(serveArgs, opts.bin);

  for (const a of args) {
    if (a.includes("test-master-passphrase") || a.includes("NOT-FOR-PRODUCTION")) {
      throw new Error("Harness invariant broken: master passphrase appeared in argv");
    }
  }

  // For --master-key-fd, pass the open descriptor as stdio[3] so the child can read it.
  const stdio: Array<"pipe" | "ignore" | number> =
    mode.type === "fd"
      ? ["ignore", "pipe", "pipe", mode.fd]
      : [stdinPayload !== undefined ? "pipe" : "ignore", "pipe", "pipe"];

  const childArgs =
    mode.type === "fd"
      ? args.map((a, i) => (args[i - 1] === "--master-key-fd" ? "3" : a))
      : args;

  const child = spawn(command, childArgs, {
    env: { ...process.env, ...opts.env },
    stdio,
  });

  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (c: Buffer) => {
    stdout += c.toString("utf8");
  });
  child.stderr?.on("data", (c: Buffer) => {
    stderr += c.toString("utf8");
  });

  if (stdinPayload !== undefined && child.stdin) {
    child.stdin.write(stdinPayload);
    child.stdin.end();
  }

  const ready = await waitForReadyFile(opts.readyFile, child, 20_000, () => stderr);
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

export class ServeStartRefusedError extends Error {
  readonly stderr: string;
  readonly code: number | null;
  constructor(code: number | null, stderr: string) {
    super(
      `server exited before ready (code=${code}). stderr will be inspected by canaries.`,
    );
    this.name = "ServeStartRefusedError";
    this.stderr = stderr;
    this.code = code;
  }
}

/** Wait until a serve child has exited (e.g. after audit tip desync shutdown). */
export async function waitForServeExit(
  server: RunningServer,
  timeoutMs = 10_000,
): Promise<number | null> {
  const child = server.process;
  if (child.exitCode !== null) return child.exitCode;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`serve did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function waitForReadyFile(
  readyFile: string,
  child: ChildProcess,
  timeoutMs: number,
  readStderr: () => string,
): Promise<{ port: number; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const onExit = (code: number | null) => {
      cleanup();
      reject(new ServeStartRefusedError(code, readStderr()));
    };

    const tryRead = () => {
      if (!existsSync(readyFile)) return;
      const raw = readFileSync(readyFile, "utf8");
      const decoded = tryParseJson(raw);
      if (!decoded.ok || typeof decoded.value !== "object" || decoded.value === null) {
        // partial write
        return;
      }
      const parsed = decoded.value as { port?: unknown; baseUrl?: unknown };
      if (typeof parsed.port === "number" && typeof parsed.baseUrl === "string") {
        cleanup();
        resolve({ port: parsed.port, baseUrl: parsed.baseUrl });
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
