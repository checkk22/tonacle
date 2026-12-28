import { describe, expect, it } from "vitest";
import {
  OPAQUE_PERMISSION_DENIED,
  toWireDenial,
} from "../../src/contracts/denial.js";

describe("opaque denial freeze", () => {
  it("deep freeze rejects mutation in strict mode", () => {
    expect(Object.isFrozen(OPAQUE_PERMISSION_DENIED)).toBe(true);
    expect(Object.isFrozen(OPAQUE_PERMISSION_DENIED.data)).toBe(true);
    expect(() => {
      (OPAQUE_PERMISSION_DENIED as { message: string }).message = "leaked";
    }).toThrow();
    expect(() => {
      (OPAQUE_PERMISSION_DENIED.data as { code: string }).code = "OTHER";
    }).toThrow();
    expect(OPAQUE_PERMISSION_DENIED.message).toBe("PERMISSION_DENIED");
    expect(OPAQUE_PERMISSION_DENIED.data.code).toBe("PERMISSION_DENIED");
  });

  it("toWireDenial returns a fresh copy", () => {
    const a = toWireDenial(OPAQUE_PERMISSION_DENIED);
    const b = toWireDenial(OPAQUE_PERMISSION_DENIED);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect(a.data).not.toBe(b.data);
    expect(a.data).not.toBe(OPAQUE_PERMISSION_DENIED.data);
    (a.data as { code: string }).code = "MUTATED";
    expect(toWireDenial(OPAQUE_PERMISSION_DENIED).data.code).toBe(
      "PERMISSION_DENIED",
    );
  });
});
