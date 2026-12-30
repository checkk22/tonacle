import { spawn, type ChildProcess } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import type { Writable } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DATA_DIR_NOT_A_DIRECTORY } from "../storage/schema-check.js";

/**
 * Exclusive coordination lock for `serve` / `reset-audit`.
 *
 * Node has no flock API. Rather than a fragile native addon, we hold an
 * exclusive util-linux `flock(1)` on the *data directory*. This lock only
 * works on Linux (util-linux `flock`). Directory flock survives deletion of
 * any `serve.lock` marker file, and PID reuse cannot block a legitimate reset.
 * Multiple `serve` processes cannot share one data dir (exclusive).
 *
 * The holder exits when its stdin pipe closes — including when this process
 * is SIGKILL'd — so restart cannot race an orphan lock. Release also destroys
 * the pipe and kills the child.
 */
export const SERVE_LOCK_FILE = "serve.lock";
export const SERVE_LOCK_UNAVAILABLE = "serve lock unavailable";

export type HeldServeLock = {
  release(): void;
};

function readyPath(): string {
  return path.join(
    tmpdir(),
    `tonacle-flock-ready-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
}

/** Resolve util-linux `flock` on PATH. Missing binary → undefined (ENOENT). */
export function resolveFlockBinary(): string | undefined {
  const pathEnv = process.env["PATH"] ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir === "") continue;
    const candidate = path.join(dir, "flock");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try next PATH entry
    }
  }
  return undefined;
}

async function waitReady(
  child: ChildProcess,
  readyFile: string,
  timeoutMs: number,
  spawnFailed: () => boolean,
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (spawnFailed() || child.exitCode !== null) return false;
    if (existsSync(readyFile)) return true;
    await delay(10);
  }
  return existsSync(readyFile);
}

type HoldResult =
  | { ok: true; lock: HeldServeLock }
  | { ok: false; reason: "busy" | "unavailable" };

async function hold(
  dataDir: string,
  timeoutMs: number,
  opts: { mkdir: boolean },
): Promise<HoldResult> {
  const flockBin = resolveFlockBinary();
  if (flockBin === undefined) return { ok: false, reason: "unavailable" };

  if (existsSync(dataDir) && !statSync(dataDir).isDirectory()) {
    throw new Error(DATA_DIR_NOT_A_DIRECTORY);
  }

  if (opts.mkdir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  } else if (!existsSync(dataDir)) {
    return { ok: false, reason: "busy" };
  }

  const readyFile = readyPath();
  const ready = readyFile.replace(/"/g, "");
  const args = ["--exclusive", "--nonblock", dataDir, "-c", `printf x > "${ready}"; cat >/dev/null`];
  // stdin pipe kept open by this process = lock lifetime.
  let spawnFailed = false;
  const child = spawn(flockBin, args, {
    stdio: ["pipe", "ignore", "ignore"],
  });
  child.once("error", () => {
    spawnFailed = true;
  });
  const stdin = child.stdin as Writable | null;

  const ok = await waitReady(child, readyFile, timeoutMs, () => spawnFailed);
  try {
    if (existsSync(readyFile)) unlinkSync(readyFile);
  } catch {
    // ignore
  }
  if (!ok) {
    stdin?.destroy();
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    // Spawn failure or a hung flock child → unavailable (not "serve is running").
    if (spawnFailed || child.exitCode === null) {
      return { ok: false, reason: "unavailable" };
    }
    // Nonblock flock exited without ready → another holder has the lock.
    return { ok: false, reason: "busy" };
  }
  return {
    ok: true,
    lock: {
      release() {
        try {
          stdin?.destroy();
        } catch {
          // ignore
        }
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      },
    },
  };
}

/** Take an exclusive flock on the data directory before any vault write. */
export async function acquireServeLock(dataDir: string): Promise<HeldServeLock> {
  if (resolveFlockBinary() === undefined) throw new Error(SERVE_LOCK_UNAVAILABLE);
  const held = await hold(dataDir, 5_000, { mkdir: true });
  if (!held.ok) throw new Error(SERVE_LOCK_UNAVAILABLE);
  return held.lock;
}

/**
 * Non-blocking exclusive try for reset-audit. Returns undefined when serve
 * (or another reset) already holds the directory flock, or when the data
 * directory does not exist (never mkdirs). Throws when `flock` is missing or
 * fails to launch, and when the path exists but is not a directory.
 */
export async function tryAcquireExclusiveServeLock(
  dataDir: string,
): Promise<HeldServeLock | undefined> {
  if (resolveFlockBinary() === undefined) throw new Error(SERVE_LOCK_UNAVAILABLE);
  const held = await hold(dataDir, 2_000, { mkdir: false });
  if (!held.ok) {
    if (held.reason === "unavailable") throw new Error(SERVE_LOCK_UNAVAILABLE);
    return undefined;
  }
  return held.lock;
}
