import { describe, expect, it } from "vitest";
import {
  assertHttpBind,
  containerBindWarning,
  detectInContainer,
  isTrustedContainerMarker,
} from "../../src/vault/http.js";

describe("container marker detection (B1)", () => {
  it("accepts a regular file owned by root", () => {
    expect(
      isTrustedContainerMarker("/.dockerenv", () => ({
        isFile: () => true,
        uid: 0,
      })),
    ).toBe(true);
  });

  it("refuses non-root ownership", () => {
    expect(
      isTrustedContainerMarker("/.dockerenv", () => ({
        isFile: () => true,
        uid: 1000,
      })),
    ).toBe(false);
  });

  it("refuses non-regular files (symlink / dir)", () => {
    expect(
      isTrustedContainerMarker("/.dockerenv", () => ({
        isFile: () => false,
        uid: 0,
      })),
    ).toBe(false);
  });

  it("refuses missing markers", () => {
    expect(
      isTrustedContainerMarker("/.dockerenv", () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }),
    ).toBe(false);
  });

  it("detectInContainer is true when any trusted marker is present", () => {
    expect(
      detectInContainer(["/.dockerenv", "/run/.containerenv"], (p) => {
        if (p === "/run/.containerenv") return { isFile: () => true, uid: 0 };
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }),
    ).toBe(true);
  });

  it("assertHttpBind allows 0.0.0.0 only with containerBindAny + inContainer", () => {
    expect(() =>
      assertHttpBind({
        bind: "0.0.0.0",
        listenPort: 8787,
        publicPort: 8787,
        containerBindAny: true,
        inContainer: true,
      }),
    ).not.toThrow();
    expect(containerBindWarning("0.0.0.0", 8787)).toMatch(/127\.0\.0\.1/);
    expect(() =>
      assertHttpBind({
        bind: "0.0.0.0",
        listenPort: 8787,
        publicPort: 8787,
        containerBindAny: true,
        inContainer: false,
      }),
    ).toThrow(/outside a container/);
  });
});
