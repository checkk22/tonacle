import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ENV_ACCESS_MUTANTS,
  validateEnvAccessMutants,
} from "../../scripts/mutation-matrix.mjs";
import {
  ENV_WHITELIST,
  scanFile,
  scanSnippet,
  scanTree,
  type EnvAccessViolation,
} from "./env-access-scan.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function formatViolations(violations: readonly EnvAccessViolation[]): string {
  return violations
    .map((v) => `${v.file}: ${v.variable} — ${v.reason}`)
    .join("\n");
}

describe("no env escape in product sources", () => {
  it("whitelist entries are typed {file, variable, reason} and cover only cli master-key refusal", () => {
    expect(ENV_WHITELIST.length).toBe(2);
    for (const entry of ENV_WHITELIST) {
      expect(Object.keys(entry).sort()).toEqual(["file", "reason", "variable"]);
      expect(entry.file).toBe("cli.ts");
      expect(entry.reason.length).toBeGreaterThan(0);
    }
    expect(ENV_WHITELIST.map((e) => e.variable).sort()).toEqual([
      "MASTER_KEY",
      "TONACLE_MASTER_KEY",
    ]);
  });

  it("src/ has no env access outside the whitelist (TypeScript AST)", () => {
    const violations = scanTree(root, "src", [".ts"]);
    expect(violations, formatViolations(violations)).toEqual([]);
  });

  it("dist/src/ has no env access outside the whitelist after build (TypeScript AST)", () => {
    const distCli = path.join(root, "dist/src/cli.js");
    expect(
      existsSync(distCli),
      "dist/src/cli.js missing — run npm run build before unit tests",
    ).toBe(true);
    const violations = scanTree(root, "dist/src", [".js"]);
    expect(violations, formatViolations(violations)).toEqual([]);
  });

  it("ENV_ACCESS_MUTANTS fixtures exist and are declared in the matrix", () => {
    const check = validateEnvAccessMutants(root);
    expect(check).toEqual({ ok: true });
    expect(ENV_ACCESS_MUTANTS.length).toBeGreaterThanOrEqual(4);
  });

  it("each ENV_ACCESS_MUTANT is killed by the AST scan", () => {
    for (const mutant of ENV_ACCESS_MUTANTS) {
      const absolute = path.join(root, mutant.fixture);
      const text = readFileSync(absolute, "utf8");
      const violations = scanSnippet(mutant.fixture, text);
      expect(
        violations.length,
        `${mutant.id} produced no violation:\n${text}`,
      ).toBeGreaterThan(0);
      const blob = formatViolations(violations);
      const killed =
        blob.includes(mutant.reason) ||
        violations.some(
          (v) =>
            v.reason.includes(mutant.needle) ||
            v.variable.includes(mutant.needle),
        );
      expect(
        killed,
        `${mutant.id} not killed for expected reason (${mutant.reason}); got:\n${blob}`,
      ).toBe(true);
    }
  });

  it("scans real product cli.ts master-key checks as the only allowed env reads", () => {
    const violations = scanFile(root, path.join(root, "src/cli.ts"));
    expect(violations, formatViolations(violations)).toEqual([]);
  });
});
