import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

  it("matches the exact closed-surface diagnostics for the scenario bypass fixture", () => {
    const { status, diagnostics } = eslintJson(["harness/scenarios/_lint_bypass_fixture.ts"]);
    expect(status).toBe(1);
    expect(diagnostics).toEqual(EXPECTED_SCENARIO_FIXTURE_DIAGNOSTICS);
  });

  it("rejects undeclared assertion globals in scenarios", () => {
    const names = ["expect", "assert", "chai", "global"];
    const { diagnostics } = eslintStdin(
      "harness/scenarios/a-e2e.test.ts",
      names.map((n, i) => `export const g${i} = ${n};`).join("\n"),
    );
    expect(diagnostics).toEqual(
      names.map((n, i) => [
        i + 1,
        "tonacle/scenario-closed-globals",
        `Harness scenarios may not use the global '${n}'.`,
      ]),
    );
  });

  it("confines try/catch in harness/lib and bans toThrow/.rejects/.catch everywhere", () => {
    const code = [
      "export async function f(p: Promise<void>, e: Record<string, () => void>) {",
      "  try { await p; } catch { return; }",
      "  e.toThrow?.();",
      "  e.rejects?.();",
      "  await p.catch(() => undefined);",
      "}",
    ].join("\n");
    const lines = (file: string) => eslintStdin(file, code).diagnostics.map((d) => d[0]);
    expect(lines("harness/lib/cli.ts")).toEqual([2, 3, 4, 5]);
    expect(lines("harness/lib/mcp.ts")).toEqual([3, 4, 5]);
  });

  it("fails the gate for non-.ts files under harness", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tonacle-ext-"));
    const gate = () =>
      spawnSync(process.execPath, [path.join(root, "scripts/assert-harness-ts.mjs"), dir], {
        encoding: "utf8",
      });
    try {
      writeFileSync(path.join(dir, "ok.ts"), "");
      expect(gate().status).toBe(0);
      writeFileSync(path.join(dir, "bad.mjs"), "");
      const result = gate();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("bad.mjs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

type Diagnostic = [line: number, rule: string, message: string];

function eslintJson(args: string[], input?: string) {
  const result = spawnSync(
    process.execPath,
    [path.join(root, "node_modules/eslint/bin/eslint.js"), "--no-ignore", "-f", "json", ...args],
    { encoding: "utf8", cwd: root, ...(input === undefined ? {} : { input }) },
  );
  const parsed = JSON.parse(result.stdout) as Array<{
    messages: Array<{ line: number; ruleId: string; message: string }>;
  }>;
  const diagnostics: Diagnostic[] = (parsed[0]?.messages ?? []).map((m) => [
    m.line,
    m.ruleId,
    m.message,
  ]);
  return { status: result.status, diagnostics };
}

function eslintStdin(file: string, code: string) {
  return eslintJson(["--stdin", "--stdin-filename", file], code);
}

const EXPECTED_SCENARIO_FIXTURE_DIAGNOSTICS: Diagnostic[] = [
  [7, "tonacle/scenario-closed-imports", "Harness scenarios may only import from harness/lib/scenario.ts."],
  [8, "tonacle/scenario-closed-imports", "Harness scenarios may only import from harness/lib/scenario.ts."],
  [9, "tonacle/scenario-closed-imports", "Harness scenarios may only import from harness/lib/scenario.ts."],
  [20, "no-restricted-syntax", "Harness scenarios forbid computed member access unless the key is a numeric literal."],
  [22, "tonacle/scenario-closed-globals", "Harness scenarios may not use the global 'Reflect'."],
  [24, "no-restricted-syntax", "Harness scenarios forbid object destructuring; read properties with a dot."],
  [27, "no-restricted-syntax", "Harness scenarios forbid computed member access unless the key is a numeric literal."],
  [28, "no-restricted-syntax", "Harness scenarios forbid computed member access unless the key is a numeric literal."],
  [29, "no-restricted-syntax", "Harness scenarios forbid .catch; errors must surface."],
  [30, "no-restricted-syntax", "Harness scenarios forbid .then; await the promise instead."],
  [32, "@typescript-eslint/no-floating-promises", "Promises must be awaited, end with a call to .catch, or end with a call to .then with a rejection handler."],
  [35, "@typescript-eslint/no-misused-promises", "Promise returned in function argument where a void return was expected."],
  [37, "no-restricted-syntax", "Harness scenarios forbid try/catch; use a lifecycle helper for cleanup."],
  [43, "tonacle/scenario-closed-imports", "Harness scenarios forbid dynamic and non-static imports."],
  [44, "@typescript-eslint/no-require-imports", "A `require()` style import is forbidden."],
  [44, "tonacle/scenario-closed-globals", "Harness scenarios may not use the global 'require'."],
  [45, "tonacle/scenario-closed-globals", "Harness scenarios may not use the global 'globalThis'."],
  [46, "tonacle/scenario-closed-globals", "Harness scenarios may not use the global 'process'."],
  [47, "tonacle/scenario-closed-globals", "Harness scenarios may not use the global 'eval'."],
  [48, "tonacle/scenario-closed-globals", "Harness scenarios may not use the global 'Function'."],
  [49, "tonacle/scenario-closed-globals", "Harness scenarios may not use the global 'Object'."],
  [50, "tonacle/scenario-closed-globals", "Harness scenarios may not use the global 'Promise'."],
];
