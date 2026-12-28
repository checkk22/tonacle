import js from "@eslint/js";
import tseslint from "typescript-eslint";

const domains = ["health", "finance", "home", "docs"];

/** Cross-domain import bans for a given domain folder. */
function domainRestrictedImports(domain) {
  const others = domains.filter((d) => d !== domain);
  return {
    files: [`src/domains/${domain}/**/*.{js,ts}`],
    rules: {
      "no-restricted-imports": [
        "error",
        {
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
      // Exercised by test/unit/lint-boundaries.test.ts (must fail lint).
      "test/fixtures/lint-boundaries/**",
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
  // SQLite driver only inside src/storage (and harness fixtures / lib).
  {
    files: ["**/*.{js,ts}"],
    ignores: [
      "src/storage/**",
      "harness/**",
      "test/unit/migration-sqlcipher.test.ts",
    ],
    rules: {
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
          ],
        },
      ],
    },
  },
  // Product must not import harness/stub (equality test is the exception).
  {
    files: ["src/**/*.{js,ts}"],
    ignores: [],
    rules: {
      "no-restricted-imports": [
        "error",
        {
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
    rules: {
      "no-restricted-imports": [
        "error",
        {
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
  // Lint fixtures (not ignored when targeted explicitly by the unit test).
  {
    files: ["test/fixtures/lint-boundaries/health-imports-finance.ts"],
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
    files: ["harness/**/*.{js,ts}"],
    linterOptions: {
      noInlineConfig: true,
    },
    rules: {
      "no-restricted-syntax": [
        "error",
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
      ],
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
];
