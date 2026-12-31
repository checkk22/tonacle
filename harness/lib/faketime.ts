import { existsSync } from "node:fs";

const CANDIDATES = [
  "/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1",
  "/usr/lib/aarch64-linux-gnu/faketime/libfaketime.so.1",
  "/usr/lib/libfaketime.so.1",
  "/lib/x86_64-linux-gnu/faketime/libfaketime.so.1",
];

/** Absolute path to libfaketime.so.1 (install `libfaketime` in CI / locally). */
export function resolveLibfaketime(): string {
  const fromEnv = process.env["LIBFAKETIME_PATH"];
  if (fromEnv !== undefined && fromEnv !== "") {
    if (!existsSync(fromEnv)) {
      throw new Error(`LIBFAKETIME_PATH missing: ${fromEnv}`);
    }
    return fromEnv;
  }
  for (const path of CANDIDATES) {
    if (existsSync(path)) return path;
  }
  throw new Error(
    "libfaketime.so.1 not found; install libfaketime or set LIBFAKETIME_PATH",
  );
}

/**
 * Env for a child whose `Date` starts at `isoUtc` and then advances with
 * wall-clock (libfaketime `@` start-at mode — plain freeze breaks Node timers).
 * Product binaries never read test clocks — G4 uses LD_PRELOAD instead.
 */
export function faketimeEnv(isoUtc: string): NodeJS.ProcessEnv {
  const canonical = isoUtc.includes("T")
    ? isoUtc.replace("T", " ").replace(/\.\d{3}Z$/, "").replace(/Z$/, "")
    : isoUtc;
  return {
    LD_PRELOAD: resolveLibfaketime(),
    // Leading @ = start-at-and-advance (required for serve ready timers).
    FAKETIME: canonical.startsWith("@") ? canonical : `@${canonical}`,
    FAKETIME_NO_CACHE: "1",
    // Pin UTC so a parent TZ (e.g. Europe/Paris) cannot skew FAKETIME parsing.
    TZ: "UTC",
  };
}
