import { describe, expect, it } from "vitest";
import * as surface from "../../harness/lib/scenario.js";
import * as assertions from "../../harness/lib/scenario-assert.js";

describe("closed scenario surface", () => {
  it("every generic assertion throws on failure and returns undefined on success", () => {
    const cases: Record<keyof typeof assertions, [() => unknown, () => unknown]> = {
      assertEqual: [() => assertions.assertEqual(1, 1), () => assertions.assertEqual(1, 2)],
      assertNotEqual: [() => assertions.assertNotEqual(1, 2), () => assertions.assertNotEqual(1, 1)],
      assertLessThan: [() => assertions.assertLessThan(1, 2), () => assertions.assertLessThan(2, 2)],
      assertAtLeast: [() => assertions.assertAtLeast(2, 2), () => assertions.assertAtLeast(1, 2)],
      assertIncludes: [() => assertions.assertIncludes([1], 1), () => assertions.assertIncludes([1], 2)],
      assertExcludes: [() => assertions.assertExcludes("a", "b"), () => assertions.assertExcludes("a", "a")],
      assertDefined: [() => assertions.assertDefined(1, "x"), () => assertions.assertDefined(undefined, "x")],
    };
    expect(Object.keys(cases).sort()).toEqual(Object.keys(assertions).sort());
    for (const [ok, ko] of Object.values(cases)) {
      expect(ok()).toBeUndefined();
      expect(ko).toThrow();
    }
  });

  it("does not expose Vitest APIs or internal probes", () => {
    for (const name of ["expect", "assert", "chai", "test", "it", "probeOutcome", "runWithCleanup", "findCanaryLeaks"]) {
      expect(name in surface).toBe(false);
    }
    expect(Object.keys(surface.describe)).toEqual([]);
    expect(Object.keys(surface.scenarioTest)).toEqual([]);
  });
});
