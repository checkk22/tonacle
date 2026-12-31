import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Single designation for the binary under test.
 * Defaults to the product CLI; fixtures set TONACLE_BIN explicitly.
 */
export function resolveTonacleBin(): string {
  const fromEnv = process.env["TONACLE_BIN"];
  if (fromEnv && fromEnv.length > 0) {
    return path.isAbsolute(fromEnv) ? fromEnv : path.resolve(repoRoot, fromEnv);
  }
  const built = path.join(repoRoot, "dist/src/cli.js");
  if (!existsSync(built)) {
    throw new Error(
      `TONACLE_BIN unset and ${built} missing. Run npm run build (or set TONACLE_BIN).`,
    );
  }
  return built;
}

export function tonacleCommand(
  args: string[],
  binOverride?: string,
): { command: string; args: string[] } {
  const bin =
    binOverride !== undefined && binOverride !== ""
      ? path.isAbsolute(binOverride)
        ? binOverride
        : path.resolve(repoRoot, binOverride)
      : resolveTonacleBin();
  if (bin.endsWith(".js") || bin.endsWith(".mjs") || bin.endsWith(".cjs")) {
    return { command: process.execPath, args: [bin, ...args] };
  }
  return { command: bin, args };
}

export function getRepoRoot(): string {
  return repoRoot;
}
