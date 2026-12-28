import { test } from "vitest";
import { withExpectedFailureLog } from "./expect-fail.js";

/**
 * When TONACLE_EXPECT_PASS is set (conformant fixture / mutation matrix),
 * scenarios must pass. Otherwise they stay under test.fails (stub / default).
 */
export function scenarioTest(name: string, fn: () => Promise<void>): void {
  const expectPass = process.env["TONACLE_EXPECT_PASS"] === "1";
  const body = async () => withExpectedFailureLog(name, fn);
  if (expectPass) {
    test(name, body);
  } else {
    test.fails(name, body);
  }
}
