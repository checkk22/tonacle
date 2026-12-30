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
  PROCESS_MEMBER_WHITELIST_LIST,
  SCAN_EXTENSIONS,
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

function mutantInjectPaths(fixture: string): { src: string; dist: string } {
  const base = path.basename(fixture);
  if (base.endsWith(".mjs")) {
    return {
      src: `src/vault/_env_mutant_${base}`,
      dist: `dist/src/vault/_env_mutant_${base}`,
    };
  }
  const stem = base.replace(/\.(ts|mts|cts|js|cjs)$/, "");
  return {
    src: `src/vault/_env_mutant_${stem}.ts`,
    dist: `dist/src/vault/_env_mutant_${stem}.js`,
  };
}

function mutantKilled(
  violations: readonly EnvAccessViolation[],
  mutant: { reason: string; needle: string },
): boolean {
  const blob = formatViolations(violations);
  return (
    blob.includes(mutant.reason) ||
    violations.some(
      (v) =>
        v.reason.includes(mutant.needle) ||
        v.variable.includes(mutant.needle),
    )
  );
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

  it("process member whitelist matches product usage", () => {
    expect(PROCESS_MEMBER_WHITELIST_LIST).toEqual([
      "argv",
      "env",
      "exit",
      "exitCode",
      "getuid",
      "once",
      "pid",
      "stderr",
      "stdout",
    ]);
  });

  it("src/ has no env access outside the whitelist (TypeScript AST)", () => {
    const violations = scanTree(root, "src", SCAN_EXTENSIONS);
    expect(violations, formatViolations(violations)).toEqual([]);
  });

  it("dist/src/ has no env access outside the whitelist after build (TypeScript AST)", () => {
    const distCli = path.join(root, "dist/src/cli.js");
    expect(
      existsSync(distCli),
      "dist/src/cli.js missing — run npm run build before unit tests",
    ).toBe(true);
    const violations = scanTree(root, "dist/src", SCAN_EXTENSIONS);
    expect(violations, formatViolations(violations)).toEqual([]);
  });

  it("__type_tests__ is excluded because it is never emitted or imported by the product", () => {
    expect(existsSync(path.join(root, "dist/src/contracts/__type_tests__"))).toBe(
      false,
    );
    const productImport = scanTree(root, "src", SCAN_EXTENSIONS);
    expect(productImport).toEqual([]);
    // Inventory test reads files; no product module imports the directory.
    const srcText = readFileSync(path.join(root, "tsconfig.build.json"), "utf8");
    expect(srcText).toContain("src/contracts/__type_tests__");
  });

  it("ENV_ACCESS_MUTANTS fixtures exist and are declared in the matrix", () => {
    const check = validateEnvAccessMutants(root);
    expect(check).toEqual({ ok: true });
    expect(ENV_ACCESS_MUTANTS.length).toBeGreaterThanOrEqual(14);
  });

  it("each ENV_ACCESS_MUTANT is killed when injected into src/vault/ and dist/src/", () => {
    for (const mutant of ENV_ACCESS_MUTANTS) {
      const absolute = path.join(root, mutant.fixture);
      const text = readFileSync(absolute, "utf8");
      const paths = mutantInjectPaths(mutant.fixture);
      for (const injectPath of [paths.src, paths.dist]) {
        const violations = scanSnippet(injectPath, text);
        expect(
          violations.length,
          `${mutant.id} @ ${injectPath} produced no violation:\n${text}`,
        ).toBeGreaterThan(0);
        expect(
          mutantKilled(violations, mutant),
          `${mutant.id} @ ${injectPath} not killed for expected reason (${mutant.reason}); got:\n${formatViolations(violations)}`,
        ).toBe(true);
      }
    }
  });

  it("scans real product cli.ts master-key checks as the only allowed env reads", () => {
    const violations = scanFile(root, path.join(root, "src/cli.ts"));
    expect(violations, formatViolations(violations)).toEqual([]);
  });
});
