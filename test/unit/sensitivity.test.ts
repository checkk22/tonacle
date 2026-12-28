import { describe, expect, it } from "vitest";
import { effectiveSensitivity } from "../../src/contracts/sensitivity.js";

describe("sensitivity floor", () => {
  it("raises event below floor", () => {
    expect(effectiveSensitivity("secret", "public")).toBe("secret");
  });

  it("keeps event at or above floor", () => {
    expect(effectiveSensitivity("internal", "secret")).toBe("secret");
    expect(effectiveSensitivity("secret", "secret")).toBe("secret");
  });
});
