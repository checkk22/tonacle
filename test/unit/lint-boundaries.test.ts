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
    const blob = `${result.stdout}\n${result.stderr}`;
    expect(blob).toMatch(/domains\/finance|no-restricted-imports|boundaries/i);
  });

  it("rejects SQLite driver outside src/storage", () => {
    const result = eslint(
      "test/fixtures/lint-boundaries/sqlite-outside-storage.ts",
    );
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    const blob = `${result.stdout}\n${result.stderr}`;
    expect(blob).toMatch(
      /better-sqlite3|no-restricted-imports|storage/i,
    );
  });
});
