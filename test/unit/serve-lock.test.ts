import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONTROL_DB_FILE } from "../../src/contracts/keys.js";
import {
  acquireServeLock,
  SERVE_LOCK_FILE,
  tryAcquireExclusiveServeLock,
} from "../../src/vault/serve-lock.js";
import { openVault } from "../../src/vault/vault.js";

const MASTER = Buffer.from("unit-test-master");

describe("exclusive directory flock for serve/reset", () => {
  let dir: string;
  const locks: Array<{ release(): void }> = [];

  afterEach(() => {
    for (const lock of locks.splice(0)) lock.release();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("holds an exclusive flock so a second acquire fails", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-flock-"));
    const first = await acquireServeLock(dir);
    locks.push(first);
    await expect(acquireServeLock(dir)).rejects.toThrow(/serve lock unavailable/);
    await expect(tryAcquireExclusiveServeLock(dir)).resolves.toBeUndefined();
  });

  it("deleting serve.lock does not release the directory flock", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-flock-del-"));
    const held = await acquireServeLock(dir);
    locks.push(held);
    const marker = path.join(dir, SERVE_LOCK_FILE);
    writeFileSync(marker, "stale\n", { mode: 0o600 });
    unlinkSync(marker);
    expect(existsSync(marker)).toBe(false);
    await expect(tryAcquireExclusiveServeLock(dir)).resolves.toBeUndefined();
  });

  it("a reused PID in a stale serve.lock does not block a legitimate reset lock", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-flock-pid-"));
    writeFileSync(path.join(dir, SERVE_LOCK_FILE), "1\n", { mode: 0o600 });
    const lock = await tryAcquireExclusiveServeLock(dir);
    expect(lock).toBeDefined();
    locks.push(lock!);
  });

  it("takes the flock before any vault database write", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-flock-race-"));
    const held = await acquireServeLock(dir);
    locks.push(held);
    // Contending acquire fails; the empty dir still has no control.db because
    // openVault must not run without the lock in the CLI serve path.
    await expect(acquireServeLock(dir)).rejects.toThrow(/serve lock unavailable/);
    expect(existsSync(path.join(dir, CONTROL_DB_FILE))).toBe(false);
    expect(readdirSync(dir).every((name) => name !== CONTROL_DB_FILE)).toBe(true);
    // Same process may open the vault while holding the lock (CLI order).
    const vault = openVault(dir, MASTER);
    expect(existsSync(path.join(dir, CONTROL_DB_FILE))).toBe(true);
    vault.close();
  });

  it("tryAcquire on a missing data-dir does not mkdir", async () => {
    dir = path.join(tmpdir(), `tonacle-flock-missing-${Date.now()}`);
    expect(existsSync(dir)).toBe(false);
    await expect(tryAcquireExclusiveServeLock(dir)).resolves.toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });

  it("missing flock binary throws serve lock unavailable without mkdir", async () => {
    dir = path.join(tmpdir(), `tonacle-flock-enoent-${Date.now()}`);
    const emptyBin = mkdtempSync(path.join(tmpdir(), "tonacle-empty-path-"));
    const previous = process.env["PATH"];
    process.env["PATH"] = emptyBin;
    try {
      expect(existsSync(dir)).toBe(false);
      await expect(acquireServeLock(dir)).rejects.toThrow(/serve lock unavailable/);
      expect(existsSync(dir)).toBe(false);
      await expect(tryAcquireExclusiveServeLock(dir)).rejects.toThrow(
        /serve lock unavailable/,
      );
    } finally {
      process.env["PATH"] = previous;
      rmSync(emptyBin, { recursive: true, force: true });
    }
  });
});
