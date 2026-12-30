import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";

/**
 * Exclusive coordination lock for `serve` / `reset-audit`.
 *
 * Node has no flock API. Rather than a fragile native addon, we hold an
 * exclusive util-linux `flock(1)` on the *data directory* via a long-lived
 * child (`sleep infinity`). Directory flock survives deletion of any
 * `serve.lock` marker file, and PID reuse cannot block a legitimate reset.
 * Multiple `serve` processes cannot share one data dir (exclusive).
 */
export const SERVE_LOCK_FILE = "serve.lock";

export type HeldServeLock = {
  release(): void;
};

function spawnFlock(dataDir: string, nonblock: boolean): ChildProcess {
  const args = ["--exclusive"];
  if (nonblock) args.push("--nonblock");
  args.push(dataDir, "-c", "printf x; exec sleep infinity");
  return spawn("flock", args, {
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function waitReady(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  const stdout = child.stdout;
  if (!stdout) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      if (chunk.includes("x".charCodeAt(0))) {
        cleanup();
        resolve(true);
      }
    };
    const onExit = () => {
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      clearTimeout(timer);
      stdout.off("data", onData);
      child.off("exit", onExit);
    };
    stdout.on("data", onData);
    child.on("exit", onExit);
  });
}

/** Take an exclusive flock on the data directory before any vault write. */
export async function acquireServeLock(dataDir: string): Promise<HeldServeLock> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const child = spawnFlock(dataDir, true);
  const ok = await waitReady(child, 5_000);
  if (!ok) {
    child.kill("SIGKILL");
    throw new Error("serve lock unavailable");
  }
  return {
    release() {
      if (child.exitCode === null) child.kill("SIGTERM");
    },
  };
}

/**
 * Non-blocking exclusive try for reset-audit. Returns undefined when serve
 * (or another reset) already holds the directory flock.
 */
export async function tryAcquireExclusiveServeLock(
  dataDir: string,
): Promise<HeldServeLock | undefined> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const child = spawnFlock(dataDir, true);
  const ok = await waitReady(child, 2_000);
  if (!ok) {
    child.kill("SIGKILL");
    return undefined;
  }
  return {
    release() {
      if (child.exitCode === null) child.kill("SIGTERM");
    },
  };
}
