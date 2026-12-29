import { describe as vitestDescribe, test } from "vitest";

/**
 * Suite wrapper. Vitest's own `describe` passes a TestAPI to its callback and
 * accepts skip/only options; neither reaches scenarios.
 */
export function describe(name: string, fn: () => void): void {
  vitestDescribe(name, () => {
    fn();
  });
}

/** Scenarios must pass. The callback never receives the Vitest test context. */
export function scenarioTest(name: string, fn: () => Promise<void>): void {
  test(name, async () => fn());
}
