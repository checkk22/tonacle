import js from "@eslint/js";
import tseslint from "typescript-eslint";

const domains = ["health", "finance", "home", "docs"];

const harnessRestrictedSyntax = [
  {
    selector:
      "MemberExpression[object.name=/^(test|it|describe)$/][property.name=/^(only|skip|todo|skipIf|runIf)$/]",
    message:
      "Harness forbids .only/.skip/.todo/.skipIf/.runIf. Use scenarioTest / test.fails.",
  },
  {
    selector:
      "CallExpression[callee.object.name=/^(test|it|describe)$/][callee.property.name=/^(only|skip|todo|skipIf|runIf)$/]",
    message:
      "Harness forbids .only/.skip/.todo/.skipIf/.runIf. Use scenarioTest / test.fails.",
  },
  {
    selector:
      "MemberExpression[object.name=/^(test|it|describe)$/][computed=true][property.type=/^(Literal|TemplateLiteral)$/]",
    message:
      "Harness forbids bracket access like test['only'] / test[`skip`].",
  },
  {
    selector: "Identifier[name=/^(fit|xit|fdescribe|xdescribe)$/]",
    message: "Harness forbids fit/xit/fdescribe/xdescribe.",
  },
];

const scenarioDenialGuards = [
  {
    // toThrow, toThrowError, toThrowErrorMatchingInlineSnapshot, …
    selector: "MemberExpression[property.name=/^toThrow/]",
    message:
      "Harness scenarios must not use toThrow*. Expected MCP denials go through expectOpaqueDenial.",
  },
  {
    // expect(...)[ "toThrow" ] / ["toThrowError"]
    selector:
      "MemberExpression[computed=true][property.type='Literal'][property.value=/^toThrow/]",
    message:
      "Harness scenarios must not use computed toThrow*. Expected MCP denials go through expectOpaqueDenial.",
  },
  {
    // expect(...)[ `toThrow` ]
    selector:
      "MemberExpression[computed=true][property.type='TemplateLiteral'][property.quasis.0.value.raw=/^toThrow/]",
    message:
      "Harness scenarios must not use computed toThrow*. Expected MCP denials go through expectOpaqueDenial.",
  },
  {
    // destructuring { toThrow } / { toThrowError }
    selector: "Identifier[name=/^toThrow/]",
    message:
      "Harness scenarios must not reference toThrow*. Expected MCP denials go through expectOpaqueDenial.",
  },
  {
    selector: "MemberExpression[property.name='rejects']",
    message:
      "Harness scenarios forbid .rejects; use expectOpaqueDenial for denials.",
  },
  {
    selector:
      "MemberExpression[computed=true][property.type='Literal'][property.value='rejects']",
    message:
      "Harness scenarios forbid .rejects; use expectOpaqueDenial for denials.",
  },
  {
    selector: "TryStatement",
    message:
      "Harness scenarios forbid try/catch; use afterEach or a harness/lib lifecycle helper for cleanup.",
  },
];

const scenarioFileGlobs = [
  "harness/scenarios/**/*.{js,cjs,mjs,ts,cts,mts,tsx}",
];

const noDynamicEscape = [
  {
    selector: "ImportExpression",
    message: "Dynamic import() is forbidden in src (boundary escape).",
  },
  {
    selector:
      "CallExpression[callee.name='require'], CallExpression[callee.object.name='require']",
    message: "require() is forbidden in src (boundary escape).",
  },
  {
    selector:
      "CallExpression[callee.name='createRequire'], CallExpression[callee.property.name='createRequire']",
    message: "createRequire is forbidden in src (boundary escape).",
  },
  {
    // Blocks `import { createRequire as cr }` and `import * as mod` from node:module.
    selector:
      "ImportDeclaration[source.value='node:module'], ImportDeclaration[source.value='module']",
    message: "Importing node:module is forbidden outside src/storage.",
  },
  {
    selector:
      "CallExpression[callee.object.name='process'][callee.property.name='getBuiltinModule']",
    message: "process.getBuiltinModule is forbidden outside src/storage.",
  },
];

/** Merged bans for a domain folder: other domains + harness/stub + sqlite + node:sqlite. */
function domainRestrictedImports(domain) {
  const others = domains.filter((d) => d !== domain);
  return {
    files: [`src/domains/${domain}/**/*.{js,ts}`],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": ["error", ...noDynamicEscape],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "better-sqlite3-multiple-ciphers",
              message: "SQLite access is confined to src/storage.",
            },
            {
              name: "better-sqlite3",
              message: "SQLite access is confined to src/storage.",
            },
            {
              name: "node:sqlite",
              message: "node:sqlite is forbidden outside controlled storage.",
            },
            {
              name: "sqlite",
              message: "sqlite is forbidden outside controlled storage.",
            },
          ],
          patterns: [
            ...others.map((other) => ({
              group: [
                `**/domains/${other}/**`,
                `**/domains/${other}`,
                `../${other}/**`,
                `../${other}`,
                `../../${other}/**`,
              ],
              message: `Domain "${domain}" must not import domain "${other}".`,
            })),
            {
              group: ["**/harness/**", "**/stub/**"],
              message: "Product modules must not import harness or stub.",
            },
            {
              group: ["better-sqlite3", "better-sqlite3-multiple-ciphers"],
              message: "SQLite access is confined to src/storage.",
            },
          ],
        },
      ],
    },
  };
}

/** @type {import("eslint").Linter.Config[]} */
export default [
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "coverage/**",
      "eslint.config.js",
      "scripts/**",
      "test/fixtures/lint-boundaries/**",
      // Lint only via unit test `--no-ignore` so it hits scenarios config (D2).
      "harness/scenarios/_lint_bypass_fixture.ts",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: {
        process: "readonly",
        console: "readonly",
        Buffer: "readonly",
        URL: "readonly",
        fetch: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
      },
    },
    rules: {
      "no-console": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "separate-type-imports" },
      ],
    },
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        Buffer: "readonly",
        URL: "readonly",
        fetch: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
      },
    },
    rules: {
      "no-console": "off",
    },
  },
  // Product src: no inline eslint-disable, no dynamic escapes, no harness/sqlite.
  {
    files: ["src/**/*.{js,ts}"],
    ignores: ["src/storage/**"],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": ["error", ...noDynamicEscape],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "better-sqlite3-multiple-ciphers",
              message: "SQLite access is confined to src/storage.",
            },
            {
              name: "better-sqlite3",
              message: "SQLite access is confined to src/storage.",
            },
            {
              name: "node:sqlite",
              message: "node:sqlite is forbidden outside controlled storage.",
            },
          ],
          patterns: [
            {
              group: ["**/harness/**", "**/stub/**"],
              message: "Product modules must not import harness or stub.",
            },
            {
              group: ["better-sqlite3", "better-sqlite3-multiple-ciphers"],
              message: "SQLite access is confined to src/storage.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/storage/**/*.{js,ts}"],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": ["error", ...noDynamicEscape],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "node:sqlite",
              message: "Use better-sqlite3-multiple-ciphers only.",
            },
          ],
          patterns: [
            {
              group: ["**/harness/**", "**/stub/**"],
              message: "Product modules must not import harness or stub.",
            },
            {
              group: ["**/domains/**"],
              message: "Storage must not import domain modules.",
            },
          ],
        },
      ],
    },
  },
  ...domains.map(domainRestrictedImports),
  // Explicit fixtures (targeted with --no-ignore by unit tests).
  {
    files: ["test/fixtures/lint-boundaries/health-imports-finance.ts"],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/domains/finance/**", "**/domains/finance"],
              message: 'Domain "health" must not import domain "finance".',
            },
          ],
        },
      ],
    },
  },
  {
    files: ["test/fixtures/lint-boundaries/sqlite-outside-storage.ts"],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "better-sqlite3-multiple-ciphers",
              message: "SQLite access is confined to src/storage.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["test/fixtures/lint-boundaries/dynamic-import-escape.ts"],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": ["error", ...noDynamicEscape],
    },
  },
  {
    files: ["test/fixtures/lint-boundaries/create-require-escape.ts"],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": ["error", ...noDynamicEscape],
    },
  },
  {
    files: ["test/fixtures/lint-boundaries/create-require-alias-escape.ts"],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": ["error", ...noDynamicEscape],
    },
  },
  {
    files: ["test/fixtures/lint-boundaries/node-module-namespace-escape.ts"],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": ["error", ...noDynamicEscape],
    },
  },
  {
    files: ["test/fixtures/lint-boundaries/get-builtin-module-escape.ts"],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": ["error", ...noDynamicEscape],
    },
  },
  {
    files: ["test/fixtures/lint-boundaries/node-sqlite-escape.ts"],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "node:sqlite",
              message: "node:sqlite is forbidden outside controlled storage.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["test/fixtures/lint-boundaries/eslint-disable-escape.ts"],
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/domains/finance/**"],
              message: 'Domain "health" must not import domain "finance".',
            },
          ],
        },
      ],
    },
  },
  {
    files: ["harness/**/*.{js,ts}"],
    linterOptions: {
      noInlineConfig: true,
    },
    rules: {
      "no-restricted-syntax": ["error", ...harnessRestrictedSyntax],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "**/stub/**",
                "**/dist/stub/**",
                "../stub/*",
                "../../stub/*",
                "**/src/**",
              ],
              message:
                "Harness is black-box: drive the binary via TONACLE_BIN, never import stub/product modules.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["harness/**/*.{js,ts}"],
    ignores: ["harness/lib/scenario-test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "vitest",
              importNames: ["test", "it"],
              message:
                "Do not import test/it from vitest outside scenario-test.ts; use scenarioTest.",
            },
          ],
          patterns: [
            {
              group: [
                "**/stub/**",
                "**/dist/stub/**",
                "../stub/*",
                "../../stub/*",
                "**/src/**",
              ],
              message:
                "Harness is black-box: drive the binary via TONACLE_BIN, never import stub/product modules.",
            },
          ],
        },
      ],
    },
  },
  {
    files: scenarioFileGlobs,
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": [
        "error",
        ...harnessRestrictedSyntax,
        ...scenarioDenialGuards,
      ],
    },
  },
];
