import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function eslint(file: string) {
  return spawnSync(
    process.execPath,
    [
      path.join(root, "node_modules/eslint/bin/eslint.js"),
      "--no-ignore",
      path.join(root, file),
    ],
    { encoding: "utf8", cwd: root },
  );
}

describe("mechanical domain / storage boundaries", () => {
  it("rejects cross-domain import (health → finance)", () => {
    const result = eslint(
      "test/fixtures/lint-boundaries/health-imports-finance.ts",
    );
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(
      /domains\/finance|no-restricted-imports/i,
    );
  });

  it("rejects SQLite driver outside src/storage", () => {
    const result = eslint(
      "test/fixtures/lint-boundaries/sqlite-outside-storage.ts",
    );
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(
      /better-sqlite3|no-restricted-imports|storage/i,
    );
  });

  it("rejects dynamic import()", () => {
    const result = eslint(
      "test/fixtures/lint-boundaries/dynamic-import-escape.ts",
    );
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/import\(\)|Dynamic import/i);
  });

  it("rejects createRequire", () => {
    const result = eslint(
      "test/fixtures/lint-boundaries/create-require-escape.ts",
    );
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/createRequire/i);
  });

  it("rejects node:sqlite", () => {
    const result = eslint(
      "test/fixtures/lint-boundaries/node-sqlite-escape.ts",
    );
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/node:sqlite/i);
  });

  it("rejects eslint-disable bypass (noInlineConfig)", () => {
    const result = eslint(
      "test/fixtures/lint-boundaries/eslint-disable-escape.ts",
    );
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    const blob = `${result.stdout}\n${result.stderr}`;
    expect(blob).toMatch(
      /Inline configuration|noInlineConfig|no-restricted-imports|finance/i,
    );
  });

  it("rejects createRequire alias", () => {
    const result = eslint(
      "test/fixtures/lint-boundaries/create-require-alias-escape.ts",
    );
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(
      /createRequire|node:module/i,
    );
  });

  it("rejects node:module namespace import", () => {
    const result = eslint(
      "test/fixtures/lint-boundaries/node-module-namespace-escape.ts",
    );
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/node:module/i);
  });

  it("rejects process.getBuiltinModule", () => {
    const result = eslint(
      "test/fixtures/lint-boundaries/get-builtin-module-escape.ts",
    );
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/getBuiltinModule/i);
  });

  it("rejects toThrow / rejects / try-catch bypasses under harness/scenarios config", () => {
    // D2: path is under harness/scenarios/ so it gets the exact scenarios rules.
    const result = eslint("harness/scenarios/_lint_bypass_fixture.ts");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    const blob = `${result.stdout}\n${result.stderr}`;
    expect(blob).toMatch(/toThrow|expectOpaqueDenial/i);
    expect(blob).toMatch(/rejects/i);
    expect(blob).toMatch(/try\/catch|TryStatement|lifecycle helper/i);
  });
});

