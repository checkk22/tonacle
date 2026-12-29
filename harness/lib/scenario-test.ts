import { describe as vitestDescribe, test } from "vitest";
import { runLoggingFailure } from "./lifecycle.js";

/**
 * Suite wrapper. Vitest's own `describe` passes a TestAPI to its callback and
 * accepts skip/only options; neither reaches scenarios.
 */
export function describe(name: string, fn: () => void): void {
  vitestDescribe(name, () => {
    fn();
  });
}

/**
 * Scenarios expect pass against the product binary (default) and fixtures under
 * TONACLE_EXPECT_PASS=1. Set TONACLE_EXPECT_FAIL=1 only for deliberate red runs.
 * The callback never receives the Vitest test context.
 */
export function scenarioTest(name: string, fn: () => Promise<void>): void {
  const expectFail = process.env["TONACLE_EXPECT_FAIL"] === "1";
  const body = async () => runLoggingFailure(name, () => fn());
  if (expectFail) {
    test.fails(name, body);
  } else {
    test(name, body);
  }
}
