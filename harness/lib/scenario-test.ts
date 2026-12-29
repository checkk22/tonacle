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
 * When TONACLE_EXPECT_PASS is set (conformant fixture / mutation matrix),
 * scenarios must pass. Otherwise they stay under test.fails (stub / default).
 * The callback never receives the Vitest test context.
 */
export function scenarioTest(name: string, fn: () => Promise<void>): void {
  const expectPass = process.env["TONACLE_EXPECT_PASS"] === "1";
  const body = async () => runLoggingFailure(name, () => fn());
  if (expectPass) {
    test(name, body);
  } else {
    test.fails(name, body);
  }
}
