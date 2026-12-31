/**
 * Fixture double of product directory flock (util-linux flock(1) + stdin pipe).
 * Same exclusion semantics so product/fixture reset-audit races stay meaningful.
 * The lock only works on Linux (util-linux `flock`).
 */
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

export type HeldServeLock = {
  release(): void | Promise<void>;
};

function readyPath(): string {
  return path.join(
    tmpdir(),
    `tonacle-fx-flock-ready-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
}

const FLOCK_BINARIES = Object.freeze(["/usr/bin/flock", "/bin/flock"]);

function resolveFlockBinary(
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
    throw new Error("data dir is not a directory");
  }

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
  const args = [
    "--exclusive",
    "--nonblock",
    dataDir,
    "-c",
    `/usr/bin/printf x > "${ready}"; exec /bin/cat >/dev/null`,
  ];
  let spawnFailed = false;
  const child = spawn(flockBin, args, {
    stdio: ["pipe", "ignore", "ignore"],
  });
  child.once("error", () => {
    spawnFailed = true;
  });
  const stdin = child.stdin as Writable | null;
  const ok = await waitReady(child, readyFile, timeoutMs, () => spawnFailed);
  const gotReady = ok || existsSync(readyFile);
  try {
    if (existsSync(readyFile)) unlinkSync(readyFile);
  } catch {
    // ignore
  }
  if (!gotReady) {
    const stillRunning = child.exitCode === null && !spawnFailed;
    stdin?.destroy();
    child.kill("SIGKILL");
    await waitChildExit(child, 500);
    cleanupCreatedDir();
    if (spawnFailed || stillRunning) {
      return { ok: false, reason: "unavailable" };
    }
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

export async function acquireServeLock(dataDir: string): Promise<HeldServeLock> {
  if (resolveFlockBinary() === undefined) throw new Error("serve lock unavailable");
  const held = await hold(dataDir, 5_000, { mkdir: true });
  if (!held.ok) throw new Error("serve lock unavailable");
  return held.lock;
}

export async function tryAcquireExclusiveServeLock(
  dataDir: string,
): Promise<HeldServeLock | undefined> {
  if (resolveFlockBinary() === undefined) throw new Error("serve lock unavailable");
  const held = await hold(dataDir, 5_000, { mkdir: false });
  if (!held.ok) {
    if (held.reason === "unavailable") throw new Error("serve lock unavailable");
    return undefined;
  }
  return held.lock;
}
