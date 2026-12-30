import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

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

const READY = "x".charCodeAt(0);

async function waitReady(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  const stdout = child.stdout;
  if (!stdout) return false;
  const fd = stdout.fd;
  if (typeof fd !== "number" || fd < 0) {
    // fd may be unavailable until the stream opens; fall back to 'data'.
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve(false);
      }, timeoutMs);
      const onData = (chunk: Buffer) => {
        if (chunk.includes(READY)) {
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
  const buf = Buffer.alloc(1);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (child.exitCode !== null) return false;
    try {
      const n = readSync(fd, buf, 0, 1, null);
      if (n === 1 && buf[0] === READY) return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EAGAIN" && code !== "EWOULDBLOCK") return false;
    }
    await delay(10);
  }
  return false;
}

function spawnFlock(dataDir: string, nonblock: boolean): ChildProcess {
  const args = ["--exclusive"];
  if (nonblock) args.push("--nonblock");
  args.push(dataDir, "-c", "printf x; exec sleep infinity");
  return spawn("flock", args, {
    stdio: ["ignore", "pipe", "ignore"],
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
