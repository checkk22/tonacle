import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Marker file listing live serve PIDs (one per line). Mode 0600. */
export const SERVE_LOCK_FILE = "serve.lock";

export function serveLockPath(dataDir: string): string {
  return path.join(dataDir, SERVE_LOCK_FILE);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (
      err !== null &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code: unknown }).code === "EPERM"
    ) {
      return true;
    }
    return false;
  }
}

function readPids(file: string): number[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function writePids(file: string, pids: number[]): void {
  const live = [...new Set(pids)].filter(pidAlive);
  if (live.length === 0) {
    if (existsSync(file)) unlinkSync(file);
    return;
  }
  writeFileSync(file, `${live.join("\n")}\n`, { mode: 0o600 });
}

/** True when at least one live serve process is listed for this vault. */
export function serveIsRunning(dataDir: string): boolean {
  const file = serveLockPath(dataDir);
  const live = readPids(file).filter(pidAlive);
  writePids(file, live);
  return live.length > 0;
}

export function acquireServeLock(dataDir: string): void {
  const file = serveLockPath(dataDir);
  const pids = readPids(file).filter(pidAlive);
  pids.push(process.pid);
  writePids(file, pids);
}

export function releaseServeLock(dataDir: string): void {
  const file = serveLockPath(dataDir);
  writePids(
    file,
    readPids(file).filter((pid) => pid !== process.pid),
  );
}
