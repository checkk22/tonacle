import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { createServeLifecycle } from "../../src/vault/serve-lifecycle.js";
import {
  acquireServeLock,
  tryAcquireExclusiveServeLock,
} from "../../src/vault/serve-lock.js";

describe("serve lifecycle LIFO stop order", () => {
  let dir: string;
  const locks: Array<{ release(): void }> = [];

  afterEach(() => {
    for (const lock of locks.splice(0)) {
      try {
        lock.release();
      } catch {
        // ignore
      }
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("holds the flock through a delayed MQTT stop; reset cannot acquire", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-life-"));
    const flock = await acquireServeLock(dir);
    locks.push(flock);

    const order: string[] = [];
    const life = createServeLifecycle();
    life.push({
      name: "flock",
      release: () => {
        order.push("flock");
        const releasing = flock.release();
        locks.pop();
        return releasing;
      },
    });
    life.push({
      name: "vault",
      release: () => {
        order.push("vault");
      },
    });
    life.push({
      name: "mqtt",
      release: async () => {
        await delay(400);
        order.push("mqtt");
      },
    });
    life.push({
      name: "http",
      release: async () => {
        order.push("http");
      },
    });

    const stopping = life.stop();
    await delay(80);
    // Still inside delayed MQTT release — exclusive reset must be refused.
    expect(order).toEqual(["http"]);
    await expect(tryAcquireExclusiveServeLock(dir)).resolves.toBeUndefined();

    await stopping;
    expect(order).toEqual(["http", "mqtt", "vault", "flock"]);
    // The flock child has exited; poll briefly for the kernel lock to drop.
    let after: Awaited<ReturnType<typeof tryAcquireExclusiveServeLock>>;
    for (let i = 0; i < 40; i++) {
      after = await tryAcquireExclusiveServeLock(dir);
      if (after !== undefined) break;
      await delay(25);
    }
    expect(after).toBeDefined();
    locks.push(after!);
  });

  it("mutant that releases flock first is detectable during delayed MQTT stop", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-life-mut-"));
    const flock = await acquireServeLock(dir);
    locks.push(flock);

    // Mutant stop: flock first, then HTTP / MQTT / vault (wrong order).
    const mutantStop = async () => {
      await flock.release();
      locks.pop();
      await delay(400); // pretend MQTT is still closing
    };

    const racing = mutantStop();
    await delay(40);
    const sneaky = await tryAcquireExclusiveServeLock(dir);
    expect(sneaky).toBeDefined();
    locks.push(sneaky!);
    await racing;
  });
});
