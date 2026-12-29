import { describe, expect, it } from "vitest";
import { runWithCleanup } from "../../harness/lib/lifecycle.js";

describe("lifecycle runWithCleanup", () => {
  it("throws AggregateError containing body and cleanup failures", async () => {
    const bodyErr = new Error("assertion failed");
    const cleanupErr = new Error("cleanup failed");
    let caught: unknown;
    try {
      await runWithCleanup(
        async () => {
          throw bodyErr;
        },
        () => {
          throw cleanupErr;
        },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    const agg = caught as AggregateError;
    expect(agg.message).toBe("assertion and cleanup both failed");
    expect(agg.errors).toEqual([bodyErr, cleanupErr]);
  });

  it("rethrows the body error when cleanup succeeds", async () => {
    const bodyErr = new Error("assertion failed");
    await expect(
      runWithCleanup(
        async () => {
          throw bodyErr;
        },
        () => undefined,
      ),
    ).rejects.toBe(bodyErr);
  });
});
