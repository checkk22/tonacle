import { spawn, type ChildProcess } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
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
 * the pipe and kills the child, then waits for exit so the kernel flock drops
 * before the next tryAcquire.
 */
export const SERVE_LOCK_FILE = "serve.lock";
export const SERVE_LOCK_UNAVAILABLE = "serve lock unavailable";

export type HeldServeLock = {
  release(): void | Promise<void>;
};

function readyPath(): string {
  return path.join(
    tmpdir(),
    `tonacle-flock-ready-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
}

/** Fixed absolute locations for util-linux `flock` (no PATH / env lookup). */
export const FLOCK_BINARIES = Object.freeze(["/usr/bin/flock", "/bin/flock"]);

/** Resolve util-linux `flock`. Missing binary → undefined (ENOENT). */
export function resolveFlockBinary(
  candidates: readonly string[] = FLOCK_BINARIES,
): string | undefined {
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try next candidate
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

function waitChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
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

  // flock(1) can only lock an existing directory. Track whether we created it
  // so a failed acquire can leave no orphan data-dir behind.
  const createdDir = opts.mkdir && !existsSync(dataDir);
  if (opts.mkdir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  } else if (!existsSync(dataDir)) {
    return { ok: false, reason: "busy" };
  }

  const cleanupCreatedDir = () => {
    if (!createdDir) return;
    try {
      if (existsSync(dataDir) && readdirSync(dataDir).length === 0) {
        rmdirSync(dataDir);
      }
    } catch {
      // ignore
    }
  };

  const readyFile = readyPath();
  const ready = readyFile.replace(/"/g, "");
  // Absolute helpers only — flock must not depend on PATH (no env barrier escape).
  const args = [
    "--exclusive",
    "--nonblock",
    dataDir,
    "-c",
    `/usr/bin/printf x > "${ready}"; exec /bin/cat >/dev/null`,
  ];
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
  // Slow hosts may land the ready file on the last poll tick; re-check once.
  const gotReady = ok || existsSync(readyFile);
  try {
    if (existsSync(readyFile)) unlinkSync(readyFile);
  } catch {
    // ignore
  }
  if (!gotReady) {
    const stillRunning = child.exitCode === null && !spawnFailed;
    stdin?.destroy();
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    await waitChildExit(child, 500);
    cleanupCreatedDir();
    // Spawn failure or a hung flock child → unavailable (not "serve is running").
    if (spawnFailed || stillRunning) {
      return { ok: false, reason: "unavailable" };
    }
    // util-linux flock --nonblock exits 1 when another holder has the lock.
    // Any other exit (fake flock, crash, exit 0 without ready) is unavailable.
    if (child.exitCode === 1) {
      return { ok: false, reason: "busy" };
    }
    return { ok: false, reason: "unavailable" };
  }
  return {
    ok: true,
    lock: {
      async release() {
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
        await waitChildExit(child, 1_000);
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
  // Same budget as acquireServeLock: under load the ready file can take >2s.
  const held = await hold(dataDir, 5_000, { mkdir: false });
  if (!held.ok) {
    if (held.reason === "unavailable") throw new Error(SERVE_LOCK_UNAVAILABLE);
    return undefined;
  }
  return held.lock;
}
