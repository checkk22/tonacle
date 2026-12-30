import path from "node:path";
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
      "MemberExpression[object.name=/^(test|it|describe)$/][computed=true][property.type=/^(Literal|TemplateLiteral)$/]",
    message:
      "Harness forbids bracket access like test['only'] / test[`skip`].",
  },
  {
    selector: "Identifier[name=/^(fit|xit|fdescribe|xdescribe)$/]",
    message: "Harness forbids fit/xit/fdescribe/xdescribe.",
  },
];

const libMatcherBans = [
  {
    selector:
      "Identifier[name=/^toThrow/], Literal[value=/^toThrow/], TemplateElement[value.cooked=/^toThrow/]",
    message: "harness/lib forbids toThrow*; assertions throw via harness/lib helpers.",
  },
  {
    selector:
      "Identifier[name='rejects'], Literal[value='rejects'], TemplateElement[value.cooked='rejects']",
    message: "harness/lib forbids .rejects; assertions throw via harness/lib helpers.",
  },
];

const libPromiseChainBans = [
  {
    selector: "Identifier[name=/^(catch|then)$/]",
    message: "harness/lib forbids .catch and .then; await the promise instead.",
  },
];

const libTryBan = {
  selector: "TryStatement",
  message: "harness/lib try/catch is limited to the closed error-handling module list.",
};

/**
 * Closed list of harness/lib modules allowed to use try/catch.
 * - lifecycle.ts: run cleanup after a failure (AggregateError if both fail) and
 *   log an expected scenario failure before rethrowing it.
 * - mcp.ts: turn a JSON-RPC error thrown by tools/call into { ok: false }.
 * - outcome.ts: observe the expected failure of a JSON decode or a DB open probe.
 */
const libErrorHandlingAllowlist = [
  "harness/lib/lifecycle.ts",
  "harness/lib/mcp.ts",
  "harness/lib/outcome.ts",
];

const scenarioSyntax = [
  {
    selector: "TryStatement",
    message: "Harness scenarios forbid try/catch; use a lifecycle helper for cleanup.",
  },
  {
    selector: "MemberExpression[computed=false][property.name='catch']",
    message: "Harness scenarios forbid .catch; errors must surface.",
  },
  {
    selector: "MemberExpression[computed=false][property.name='then']",
    message: "Harness scenarios forbid .then; await the promise instead.",
  },
  {
    selector:
      "MemberExpression[computed=true]:not([property.type='Literal'][property.raw=/^[0-9]+$/])",
    message:
      "Harness scenarios forbid computed member access unless the key is a numeric literal.",
  },
  {
    selector: "ObjectPattern",
    message: "Harness scenarios forbid object destructuring; read properties with a dot.",
  },
];

const scenarioEntry = path.join(import.meta.dirname, "harness/lib/scenario.js");

const scenarioClosedImports = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      closed: "Harness scenarios may only import from harness/lib/scenario.ts.",
      dynamic: "Harness scenarios forbid dynamic and non-static imports.",
    },
  },
  create(context) {
    const dir = path.dirname(context.filename);
    const check = (node) => {
      const source = String(node.source.value);
      if (!source.startsWith(".") || path.resolve(dir, source) !== scenarioEntry) {
        context.report({ node, messageId: "closed" });
      }
    };
    const dynamic = (node) => context.report({ node, messageId: "dynamic" });
    return {
      ImportDeclaration: check,
      ExportAllDeclaration: check,
      ExportNamedDeclaration(node) {
        if (node.source) check(node);
      },
      ImportExpression: dynamic,
      TSImportEqualsDeclaration: dynamic,
      TSImportType: dynamic,
    };
  },
};

/** The only free (non-imported, non-local) value identifiers scenarios may use. */
const scenarioAllowedGlobals = new Set(["JSON", "undefined"]);

const scenarioClosedGlobals = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      closed: "Harness scenarios may not use the global '{{name}}'.",
    },
  },
  create(context) {
    return {
      "Program:exit"() {
        const globalScope = context.sourceCode.scopeManager.globalScope;
        const refs = [
          ...globalScope.through,
          ...globalScope.variables.flatMap((v) => v.references),
        ];
        const seen = new Set();
        for (const ref of refs) {
          const id = ref.identifier;
          if (ref.isValueReference === false || ref.isTypeReference) continue;
          if (scenarioAllowedGlobals.has(id.name) || seen.has(id)) continue;
          seen.add(id);
          context.report({ node: id, messageId: "closed", data: { name: id.name } });
        }
      },
    };
  },
};

const tonaclePlugin = {
  rules: {
    "scenario-closed-imports": scenarioClosedImports,
    "scenario-closed-globals": scenarioClosedGlobals,
  },
};

const harnessBlackBoxPattern = {
  group: ["**/stub/**", "**/dist/stub/**", "../stub/*", "../../stub/*", "**/src/**"],
  message:
    "Harness is black-box: drive the binary via TONACLE_BIN, never import stub/product modules.",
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
      // Deliberate AST-scan mutants (createRequire / eval / as any / …).
      "test/fixtures/env-access-mutants/**",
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
        URLSearchParams: "readonly",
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
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": ["error", ...harnessRestrictedSyntax],
      "no-restricted-imports": ["error", { patterns: [harnessBlackBoxPattern] }],
      "@typescript-eslint/no-floating-promises": ["error", { ignoreVoid: false }],
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
  {
    files: ["harness/**/*.ts"],
    ignores: ["harness/lib/scenario-test.ts", "harness/scenarios/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            harnessBlackBoxPattern,
            {
              regex: "^(vitest|@vitest/.*|chai|assert|node:assert|uvu|node:test)(/.*)?$",
              message:
                "Only harness/lib/scenario-test.ts may import a test runner; assertion libraries are forbidden in harness.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["harness/lib/**/*.ts"],
    ignores: libErrorHandlingAllowlist,
    rules: {
      "no-restricted-syntax": [
        "error",
        ...harnessRestrictedSyntax,
        ...libMatcherBans,
        ...libPromiseChainBans,
        libTryBan,
      ],
    },
  },
  {
    files: libErrorHandlingAllowlist,
    rules: {
      "no-restricted-syntax": [
        "error",
        ...harnessRestrictedSyntax,
        ...libMatcherBans,
        ...libPromiseChainBans,
      ],
    },
  },
  // Closed scenario surface. Guards against accidental weakening only; see AGENTS.md.
  {
    files: ["harness/scenarios/**/*.ts"],
    plugins: { tonacle: tonaclePlugin },
    rules: {
      "no-restricted-imports": "off",
      "no-restricted-syntax": ["error", ...scenarioSyntax],
      "tonacle/scenario-closed-imports": "error",
      "tonacle/scenario-closed-globals": "error",
    },
  },
];
