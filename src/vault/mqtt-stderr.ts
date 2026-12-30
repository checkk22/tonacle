/**
 * Global stderr gate for MQTT reject notices: at most one line per reason per
 * window across all subscriptions, plus one summary line. Topics are emitted
 * via JSON.stringify, then U+2028/U+2029 are escaped (JSON.stringify leaves
 * those line/paragraph separators raw).
 */

/** Escape a topic for a single-line stderr field (JSON + Zl/Zp). */
export function escapeMqttTopicForStderr(topic: string): string {
  return JSON.stringify(topic).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export type MqttStderrGate = {
  /** Record a reject that may need an operator-visible stderr line. */
  note(topic: string, reason: string, subId: string, now?: number): void;
  /** Roll the window when `now` is past `windowMs`; flush summary if needed. */
  roll(now?: number): void;
  /** Force a window end (bridge stop). */
  flush(): void;
  /** Lines written so far (tests). */
  readonly lines: readonly string[];
};

export function createMqttStderrGate(windowMs: number, write = (line: string) => {
  process.stderr.write(line);
}): MqttStderrGate {
  const ms = Math.max(1_000, windowMs);
  let windowStart = Date.now();
  const loggedReasons = new Set<string>();
  let suppressed = 0;
  let summaryLogged = false;
  const lines: string[] = [];

  const emit = (line: string) => {
    lines.push(line);
    write(line);
  };

  const flushSummary = () => {
    if (summaryLogged || suppressed <= 0) return;
    summaryLogged = true;
    emit(`mqtt reject summary +${suppressed} supprimés\n`);
  };

  const rollIfNeeded = (now: number) => {
    if (now - windowStart < ms) return;
    flushSummary();
    windowStart = now;
    loggedReasons.clear();
    suppressed = 0;
    summaryLogged = false;
  };

  return {
    get lines() {
      return lines;
    },
    note(topic, reason, subId, now = Date.now()) {
      rollIfNeeded(now);
      if (loggedReasons.has(reason)) {
        suppressed += 1;
        return;
      }
      loggedReasons.add(reason);
      emit(
        `mqtt reject topic=${escapeMqttTopicForStderr(topic)} reason=${reason} sub=${subId} +${suppressed} supprimés\n`,
      );
    },
    roll(now = Date.now()) {
      rollIfNeeded(now);
    },
    flush() {
      flushSummary();
    },
  };
}
