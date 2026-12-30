/**
 * Fixture double of product directory flock (util-linux flock(1) + stdin pipe).
 * Same exclusion semantics so product/fixture reset-audit races stay meaningful.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import type { Writable } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export type HeldServeLock = {
  release(): void;
};

function readyPath(): string {
  return path.join(
    tmpdir(),
    `tonacle-fx-flock-ready-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
}

async function waitReady(
  child: ChildProcess,
  readyFile: string,
  timeoutMs: number,
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (child.exitCode !== null) return false;
    if (existsSync(readyFile)) return true;
    await delay(10);
  }
  return existsSync(readyFile);
}

async function hold(
  dataDir: string,
  timeoutMs: number,
): Promise<HeldServeLock | undefined> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const readyFile = readyPath();
  const ready = readyFile.replace(/"/g, "");
  const args = ["--exclusive", "--nonblock", dataDir, "-c", `printf x > "${ready}"; cat >/dev/null`];
  const child = spawn("flock", args, {
    stdio: ["pipe", "ignore", "ignore"],
  });
  const stdin = child.stdin as Writable | null;
  const ok = await waitReady(child, readyFile, timeoutMs);
  try {
    if (existsSync(readyFile)) unlinkSync(readyFile);
  } catch {
    // ignore
  }
  if (!ok) {
    stdin?.destroy();
    child.kill("SIGKILL");
    return undefined;
  }
  return {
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
  };
}

export async function acquireServeLock(dataDir: string): Promise<HeldServeLock> {
  const locked = await hold(dataDir, 5_000);
  if (locked === undefined) throw new Error("serve lock unavailable");
  return locked;
}

export async function tryAcquireExclusiveServeLock(
  dataDir: string,
): Promise<HeldServeLock | undefined> {
  return hold(dataDir, 2_000);
}
