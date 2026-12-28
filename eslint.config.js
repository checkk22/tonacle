import js from "@eslint/js";
import tseslint from "typescript-eslint";

/** @type {import("eslint").Linter.Config[]} */
export default [
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{js,mjs,cjs,ts}"],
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
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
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
              group: ["**/stub/**", "**/dist/stub/**", "../stub/*", "../../stub/*"],
              message:
                "Harness is black-box: drive the binary via TONACLE_BIN, never import stub/internal modules.",
            },
          ],
        },
      ],
    },
  },
  {
    // Ban direct vitest test/it imports outside the scenarioTest wrapper.
    // Blocks `const t = test; t.skip(...)` alias bypasses.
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
              group: ["**/stub/**", "**/dist/stub/**", "../stub/*", "../../stub/*"],
              message:
                "Harness is black-box: drive the binary via TONACLE_BIN, never import stub/internal modules.",
            },
          ],
        },
      ],
    },
  },
];
