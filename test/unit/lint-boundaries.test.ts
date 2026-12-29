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

  it("matches the exact closed-surface diagnostics for the scenario bypass fixture", () => {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "node_modules/eslint/bin/eslint.js"),
        "--no-ignore",
        "-f",
        "json",
        path.join(root, "harness/scenarios/_lint_bypass_fixture.ts"),
      ],
      { encoding: "utf8", cwd: root },
    );
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    const parsed = JSON.parse(result.stdout) as Array<{
      messages: Array<{ line: number; ruleId: string; message: string }>;
    }>;
    const actual = (parsed[0]?.messages ?? []).map((m) => ({
      line: m.line,
      ruleId: m.ruleId,
      message: m.message,
    }));
    expect(actual).toEqual(EXPECTED_SCENARIO_FIXTURE_DIAGNOSTICS);
  });
});

const EXPECTED_SCENARIO_FIXTURE_DIAGNOSTICS = [
  {
    line: 6,
    ruleId: "tonacle/scenario-closed-imports",
    message: "Harness scenarios may only import from ../lib/scenario.js.",
  },
  {
    line: 6,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid assertion APIs and globals that can recover them or swallow errors.",
  },
  {
    line: 6,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid assertion APIs and globals that can recover them or swallow errors.",
  },
  {
    line: 7,
    ruleId: "tonacle/scenario-closed-imports",
    message: "Harness scenarios may only import from ../lib/scenario.js.",
  },
  {
    line: 12,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid computed member access unless the key is a numeric literal.",
  },
  {
    line: 12,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid assertion APIs and globals that can recover them or swallow errors.",
  },
  {
    line: 17,
    ruleId: "no-restricted-globals",
    message: "Unexpected use of 'Reflect'. Harness scenarios forbid Reflect.",
  },
  {
    line: 17,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid assertion APIs and globals that can recover them or swallow errors.",
  },
  {
    line: 17,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid assertion APIs and globals that can recover them or swallow errors.",
  },
  {
    line: 23,
    ruleId: "no-restricted-syntax",
    message: "Harness scenarios forbid toThrow matcher keys.",
  },
  {
    line: 27,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid computed member access unless the key is a numeric literal.",
  },
  {
    line: 27,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid assertion APIs and globals that can recover them or swallow errors.",
  },
  {
    line: 31,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid assertion APIs and globals that can recover them or swallow errors.",
  },
  {
    line: 32,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid computed member access unless the key is a numeric literal.",
  },
  {
    line: 32,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid assertion APIs and globals that can recover them or swallow errors.",
  },
  {
    line: 32,
    ruleId: "no-restricted-globals",
    message: "Unexpected use of 'Promise'. Harness scenarios forbid Promise.",
  },
  {
    line: 32,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid assertion APIs and globals that can recover them or swallow errors.",
  },
  {
    line: 36,
    ruleId: "no-restricted-globals",
    message: "Unexpected use of 'Promise'. Harness scenarios forbid Promise.",
  },
  {
    line: 36,
    ruleId: "no-restricted-syntax",
    message: "Harness scenarios forbid .catch; errors must surface.",
  },
  {
    line: 36,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid assertion APIs and globals that can recover them or swallow errors.",
  },
  {
    line: 40,
    ruleId: "no-restricted-globals",
    message: "Unexpected use of 'Promise'. Harness scenarios forbid Promise.",
  },
  {
    line: 40,
    ruleId: "no-restricted-syntax",
    message: "Harness scenarios forbid .then; await the promise instead.",
  },
  {
    line: 40,
    ruleId: "no-restricted-syntax",
    message:
      "Harness scenarios forbid assertion APIs and globals that can recover them or swallow errors.",
  },
  {
    line: 48,
    ruleId: "@typescript-eslint/no-floating-promises",
    message:
      "Promises must be awaited, end with a call to .catch, or end with a call to .then with a rejection handler.",
  },
];

