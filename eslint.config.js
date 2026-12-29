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

const harnessMatcherBans = [
  {
    selector: "MemberExpression[property.name=/^toThrow/]",
    message: "Harness forbids toThrow*; denials and assertions throw via harness/lib helpers.",
  },
  {
    selector:
      "MemberExpression[computed=true][property.type='Literal'][property.value=/^toThrow/]",
    message: "Harness forbids toThrow*; denials and assertions throw via harness/lib helpers.",
  },
  {
    selector: "MemberExpression[property.name='rejects']",
    message: "Harness forbids .rejects; assertions throw via harness/lib helpers.",
  },
  {
    selector:
      "MemberExpression[computed=true][property.type='Literal'][property.value='rejects']",
    message: "Harness forbids .rejects; assertions throw via harness/lib helpers.",
  },
];

const scenarioClosedSyntax = [
  {
    selector: "ImportExpression",
    message: "Harness scenarios forbid dynamic import().",
  },
  {
    selector:
      "CallExpression[callee.name='require'], CallExpression[callee.object.name='require']",
    message: "Harness scenarios forbid require().",
  },
  {
    selector: "TryStatement",
    message:
      "Harness scenarios forbid try/catch; use a harness/lib lifecycle helper for cleanup.",
  },
  {
    selector: "MemberExpression[property.name='catch']",
    message: "Harness scenarios forbid .catch; errors must surface.",
  },
  {
    selector: "MemberExpression[property.name='then']",
    message: "Harness scenarios forbid .then; await the promise instead.",
  },
  {
    selector:
      "MemberExpression[computed=true]:not([property.type='Literal'][property.raw=/^[0-9]+$/])",
    message:
      "Harness scenarios forbid computed member access unless the key is a numeric literal.",
  },
  {
    selector:
      "Identifier[name=/^(expect|assert|chai|globalThis|process|eval|Function|Reflect|Promise)$/]",
    message:
      "Harness scenarios forbid assertion APIs and globals that can recover them or swallow errors.",
  },
  {
    selector: "Identifier[name='getOwnPropertyDescriptor']",
    message:
      "Harness scenarios forbid Object.getOwnPropertyDescriptor.",
  },
  {
    selector:
      "MemberExpression[object.name='Object'][property.name='getOwnPropertyDescriptor']",
    message:
      "Harness scenarios forbid Object.getOwnPropertyDescriptor.",
  },
  {
    selector: "Property[key.name=/^toThrow/], Property[key.value=/^toThrow/]",
    message: "Harness scenarios forbid toThrow matcher keys.",
  },
  {
    selector: "Property[key.name='rejects'], Property[key.value='rejects']",
    message: "Harness scenarios forbid rejects matcher keys.",
  },
];

const libErrorHandlingBans = [
  {
    selector: "CatchClause",
    message:
      "harness/lib try/catch is limited to the closed error-handling module list.",
  },
  {
    selector: "MemberExpression[property.name='catch']",
    message: "harness/lib forbids .catch; use the closed try/catch modules.",
  },
  {
    selector: "MemberExpression[property.name='then']",
    message: "harness/lib forbids .then; await the promise instead.",
  },
];

const scenarioFileGlobs = ["harness/scenarios/**/*.ts"];

/** Modules in harness/lib allowed to use try/catch. .then/.catch stay forbidden. */
const libErrorHandlingAllowlist = [
  "harness/lib/lifecycle.ts",
  "harness/lib/mcp.ts",
  "harness/lib/json.ts",
  "harness/lib/disk.ts",
  "harness/lib/sqlcipher.ts",
  "harness/lib/expect-fail.ts",
];

const scenarioClosedImports = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Scenarios may import only the public harness/lib/scenario.js entry.",
    },
    schema: [],
    messages: {
      closed:
        "Harness scenarios may only import from ../lib/scenario.js.",
    },
  },
  create(context) {
    function check(node, source) {
      if (source !== "../lib/scenario.js") {
        context.report({ node, messageId: "closed" });
      }
    }
    return {
      ImportDeclaration(node) {
        check(node, node.source.value);
      },
      ExportNamedDeclaration(node) {
        if (node.source) check(node, node.source.value);
      },
      ExportAllDeclaration(node) {
        check(node, node.source.value);
      },
    };
  },
};

const tonaclePlugin = {
  rules: {
    "scenario-closed-imports": scenarioClosedImports,
  },
};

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
      // Lint only via unit test `--no-ignore` so it hits scenarios config.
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
    files: ["harness/**/*.ts"],
    linterOptions: {
      noInlineConfig: true,
    },
    plugins: {
      tonacle: tonaclePlugin,
    },
    rules: {
      "no-restricted-syntax": [
        "error",
        ...harnessRestrictedSyntax,
        ...harnessMatcherBans,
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
      "@typescript-eslint/no-floating-promises": [
        "error",
        { ignoreVoid: false },
      ],
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
  {
    files: ["harness/**/*.ts"],
    ignores: ["harness/lib/scenario-test.ts", "harness/lib/scenario.ts"],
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
    files: ["harness/lib/**/*.ts"],
    ignores: libErrorHandlingAllowlist,
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": [
        "error",
        ...harnessRestrictedSyntax,
        ...harnessMatcherBans,
        ...libErrorHandlingBans,
      ],
    },
  },
  {
    files: libErrorHandlingAllowlist,
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": [
        "error",
        ...harnessRestrictedSyntax,
        ...harnessMatcherBans,
        {
          selector: "MemberExpression[property.name='catch']",
          message: "harness/lib forbids .catch; use try/catch in the closed module list.",
        },
        {
          selector: "MemberExpression[property.name='then']",
          message: "harness/lib forbids .then; await the promise instead.",
        },
      ],
    },
  },
  {
    files: scenarioFileGlobs,
    linterOptions: { noInlineConfig: true },
    languageOptions: {
      globals: {
        // Scenarios must not see process or other Node globals.
      },
    },
    plugins: {
      tonacle: tonaclePlugin,
    },
    rules: {
      "tonacle/scenario-closed-imports": "error",
      "no-restricted-syntax": [
        "error",
        ...harnessRestrictedSyntax,
        ...harnessMatcherBans,
        ...scenarioClosedSyntax,
      ],
      "no-restricted-globals": [
        "error",
        {
          name: "globalThis",
          message: "Harness scenarios forbid globalThis.",
        },
        {
          name: "process",
          message: "Harness scenarios forbid process.",
        },
        {
          name: "eval",
          message: "Harness scenarios forbid eval.",
        },
        {
          name: "Function",
          message: "Harness scenarios forbid Function.",
        },
        {
          name: "Reflect",
          message: "Harness scenarios forbid Reflect.",
        },
        {
          name: "Promise",
          message: "Harness scenarios forbid Promise.",
        },
      ],
    },
  },
];
