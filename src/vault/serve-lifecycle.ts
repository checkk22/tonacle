/**
 * LIFO serve resource stack: acquire order is flock → vault → MQTT → HTTP;
 * stop releases in exact reverse. The directory flock is always last (or left
 * for process exit if an earlier step hangs) — never released first.
 */
export type ServeResource = {
  readonly name: string;
  release(): void | Promise<void>;
};

export type ServeLifecycle = {
  /** Push a resource that was just acquired. Release order is LIFO. */
  push(resource: ServeResource): void;
  /**
   * Release resources in reverse acquire order. Errors on one step do not
   * skip the rest — the flock (bottom of the stack) still runs last.
   * Does not release the flock early on failure.
   */
  stop(): Promise<void>;
};

export function createServeLifecycle(): ServeLifecycle {
  const stack: ServeResource[] = [];

  return {
    push(resource) {
      stack.push(resource);
    },
    async stop() {
      while (stack.length > 0) {
        const top = stack.pop();
        if (top === undefined) break;
        try {
          await top.release();
        } catch {
          // Keep unwinding so flock (acquired first) still runs last.
        }
      }
    },
  };
}

/** Optional test-only delay before MQTT bridge stop (harness race window). */
export function mqttStopDelayMs(): number {
  const raw = process.env["TONACLE_TEST_DELAY_MQTT_STOP_MS"];
  if (raw === undefined || raw === "") return 0;
  if (!/^\d+$/.test(raw)) return 0;
  return Number(raw);
}
