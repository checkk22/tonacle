import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Single designation for the binary under test.
 * Later slices replace the stub by pointing TONACLE_BIN at the real server entrypoint.
 */
export function resolveTonacleBin(): string {
  const fromEnv = process.env["TONACLE_BIN"];
  if (fromEnv && fromEnv.length > 0) {
    return path.isAbsolute(fromEnv) ? fromEnv : path.resolve(repoRoot, fromEnv);
  }
  const built = path.join(repoRoot, "dist/stub/cli.js");
  if (!existsSync(built)) {
    throw new Error(
      `TONACLE_BIN unset and ${built} missing. Run npm run build (or set TONACLE_BIN).`,
    );
  }
  return built;
}

export function tonacleCommand(args: string[]): { command: string; args: string[] } {
  const bin = resolveTonacleBin();
  if (bin.endsWith(".js") || bin.endsWith(".mjs") || bin.endsWith(".cjs")) {
    return { command: process.execPath, args: [bin, ...args] };
  }
  return { command: bin, args };
}

export function getRepoRoot(): string {
  return repoRoot;
}
