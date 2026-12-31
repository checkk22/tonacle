/**
 * AST scanner — definitive process / env / dynamic-entry rules for product
 * sources under `src/` and `dist/src/`.
 *
 * Dynamic entry (whitelist):
 * - `import()` only with a string literal that is neither `process` nor
 *   `node:process` (no template-with-expression, no concatenation).
 * - `createRequire` refused everywhere; `require` refused everywhere (none
 *   used legitimately in product ESM).
 * - Any call whose argument unwraps to the literal `process` /
 *   `node:process` is refused.
 *
 * `process` members: only {@link PROCESS_MEMBER_WHITELIST}. `process.env`
 * further requires a literal key on {@link ENV_WHITELIST} for that file.
 * `process` as a value is refused. Global `*.process` / `*["process"]`,
 * imports from `process`/`node:process`, `import.meta.env`, `eval` /
 * `Function` / `.constructor`, and non-literal indexing of
 * globalThis|global|self|window are refused.
 *
 * D1: unwrap `as` / `satisfies` / `!` / `<T>x` / parentheses before classifying.
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import path from "node:path";
import ts from "typescript";

export type EnvWhitelistEntry = {
  readonly file: string;
  readonly variable: string;
  readonly reason: string;
};

export type EnvAccessViolation = {
  readonly file: string;
  readonly variable: string;
  readonly reason: string;
};

/** Master-key env keys may be read only to refuse startup. */
export const ENV_WHITELIST: readonly EnvWhitelistEntry[] = Object.freeze([
  {
    file: "cli.ts",
    variable: "TONACLE_MASTER_KEY",
    reason: "refuse startup when a master key is present in the environment",
  },
  {
    file: "cli.ts",
    variable: "MASTER_KEY",
    reason: "refuse startup when a master key is present in the environment",
  },
]);

/**
 * Non-env `process.<member>` names actually used by the product (src/).
 * Everything else on `process` is refused — including getBuiltinModule,
 * mainModule, binding, _linkedBinding, dlopen.
 */
export const PROCESS_MEMBER_WHITELIST: ReadonlySet<string> = new Set([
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

/** Sorted list form of {@link PROCESS_MEMBER_WHITELIST} for docs / tests. */
export const PROCESS_MEMBER_WHITELIST_LIST: readonly string[] = Object.freeze(
  [...PROCESS_MEMBER_WHITELIST].sort(),
);

/** R1: product trees are scanned for these extensions. */
export const SCAN_EXTENSIONS: readonly string[] = Object.freeze([
  ".ts",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
]);

const PROCESS_MODULE_SPECIFIERS = new Set(["process", "node:process"]);
const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "global", "self", "window"]);
const FORBIDDEN_GLOBAL_MEMBERS = new Set(["process", "eval", "Function"]);

function relativePosix(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function whitelistKeysFor(fileRel: string): Set<string> {
  const normalized = fileRel
    .replace(/^dist\/src\//, "")
    .replace(/^src\//, "")
    .replace(/\.(js|mjs|cjs|mts|cts)$/, ".ts");
  const keys = new Set<string>();
  for (const entry of ENV_WHITELIST) {
    if (entry.file === normalized || entry.file === fileRel) {
      keys.add(entry.variable);
    }
  }
  return keys;
}

function scriptKindFor(fileRel: string): ts.ScriptKind {
  if (
    fileRel.endsWith(".ts") ||
    fileRel.endsWith(".mts") ||
    fileRel.endsWith(".cts")
  ) {
    return ts.ScriptKind.TS;
  }
  return ts.ScriptKind.JS;
}

/** D1: peel assertions / parentheses before classifying an expression. */
export function unwrapExpression(node: ts.Expression): ts.Expression {
  let cur: ts.Expression = node;
  for (;;) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (ts.isNonNullExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (ts.isTypeAssertionExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    break;
  }
  return cur;
}

function staticStringKey(node: ts.Expression | undefined): string | undefined {
  if (node === undefined) return undefined;
  const inner = unwrapExpression(node);
  if (ts.isStringLiteralLike(inner)) return inner.text;
  return undefined;
}

function isProcessId(node: ts.Node): node is ts.Identifier {
  return ts.isIdentifier(node) && node.text === "process";
}

function isGlobalObjectId(node: ts.Node): boolean {
  const inner = ts.isExpression(node) ? unwrapExpression(node) : node;
  return ts.isIdentifier(inner) && GLOBAL_OBJECT_NAMES.has(inner.text);
}

function globalObjectName(node: ts.Expression): string {
  const inner = unwrapExpression(node);
  return ts.isIdentifier(inner) ? inner.text : "global";
}

/** Skip type-only mentions (`type X = typeof process`). */
function isTypeContext(node: ts.Node): boolean {
  let cur: ts.Node = node;
  while (cur.parent) {
    const parent: ts.Node = cur.parent;
    if (ts.isTypeQueryNode(parent) && parent.exprName === cur) return true;
    if (ts.isTypeNode(parent)) return true;
    if (ts.isImportDeclaration(parent) && parent.importClause?.isTypeOnly) {
      return true;
    }
    if (
      ts.isImportSpecifier(parent) &&
      (parent.isTypeOnly || parent.parent.parent.parent.importClause?.isTypeOnly)
    ) {
      return true;
    }
    cur = parent;
  }
  return false;
}

function pushViolation(
  out: EnvAccessViolation[],
  file: string,
  variable: string,
  reason: string,
): void {
  out.push({ file, variable, reason });
}

function isImportCall(node: ts.CallExpression): boolean {
  return node.expression.kind === ts.SyntaxKind.ImportKeyword;
}

function calleeName(node: ts.CallExpression): string | undefined {
  const cal = unwrapExpression(node.expression);
  if (ts.isIdentifier(cal)) return cal.text;
  return undefined;
}

function checkWhitelistedEnvKey(
  violations: EnvAccessViolation[],
  fileRel: string,
  allowedKeys: ReadonlySet<string>,
  key: string | undefined,
  form: "dot" | "bracket",
): void {
  if (key === undefined) {
    pushViolation(
      violations,
      fileRel,
      "<dynamic>",
      "dynamic process.env key is forbidden",
    );
    return;
  }
  if (allowedKeys.has(key)) return;
  const shown =
    form === "dot" ? `process.env.${key}` : `process.env[${JSON.stringify(key)}]`;
  pushViolation(
    violations,
    fileRel,
    key,
    allowedKeys.size === 0
      ? "process.env access is not whitelisted for this file"
      : `${shown} is not on the whitelist for this file`,
  );
}

/**
 * `process.env` appears as `node`. Parent must be `.X` or `["X"]` with a
 * whitelisted literal; otherwise bare process.env is forbidden.
 */
function checkProcessEnvParent(
  violations: EnvAccessViolation[],
  fileRel: string,
  allowedKeys: ReadonlySet<string>,
  envAccess: ts.PropertyAccessExpression,
): void {
  const parent = envAccess.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === envAccess) {
    checkWhitelistedEnvKey(violations, fileRel, allowedKeys, parent.name.text, "dot");
    return;
  }
  if (ts.isElementAccessExpression(parent) && parent.expression === envAccess) {
    checkWhitelistedEnvKey(
      violations,
      fileRel,
      allowedKeys,
      staticStringKey(parent.argumentExpression),
      "bracket",
    );
    return;
  }
  pushViolation(
    violations,
    fileRel,
    "env",
    "bare process.env reference is forbidden; only process.env.KEY or process.env[\"KEY\"] on the whitelist is allowed",
  );
}

function scanSource(
  fileRel: string,
  text: string,
  scriptKind: ts.ScriptKind,
): EnvAccessViolation[] {
  const violations: EnvAccessViolation[] = [];
  const source = ts.createSourceFile(
    fileRel,
    text,
    ts.ScriptTarget.ES2022,
    true,
    scriptKind,
  );
  const allowedKeys = whitelistKeysFor(fileRel);
  /** Bindings that alias `process` or `process.env` (still reported at bind site). */
  const processAliases = new Set<string>();
  const envAliases = new Set<string>();

  const visit = (node: ts.Node): void => {
    // (c) import.meta.env
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "env" &&
      ts.isMetaProperty(node.expression) &&
      node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
      node.expression.name.text === "meta"
    ) {
      pushViolation(
        violations,
        fileRel,
        "import.meta.env",
        "import.meta.env is forbidden in product sources",
      );
    }

    // Import … from "process" | "node:process"
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (PROCESS_MODULE_SPECIFIERS.has(spec)) {
        pushViolation(
          violations,
          fileRel,
          "process",
          `import from ${JSON.stringify(spec)} is forbidden`,
        );
        const clause = node.importClause;
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            const imported = (el.propertyName ?? el.name).text;
            if (imported === "env") envAliases.add(el.name.text);
          }
        }
        if (clause?.name) processAliases.add(clause.name.text);
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
          processAliases.add(clause.namedBindings.name.text);
        }
      }
    }

    // createRequire: named / default / namespace import binding
    if (ts.isImportDeclaration(node) && node.importClause) {
      const clause = node.importClause;
      if (clause.name?.text === "createRequire") {
        pushViolation(
          violations,
          fileRel,
          "createRequire",
          "createRequire is forbidden in product sources",
        );
      }
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (imported === "createRequire" || el.name.text === "createRequire") {
            pushViolation(
              violations,
              fileRel,
              "createRequire",
              "createRequire is forbidden in product sources",
            );
          }
        }
      }
    }

    // CallExpression rules: import(), require, createRequire, eval, Function,
    // literal process/node:process args.
    if (ts.isCallExpression(node)) {
      if (isImportCall(node)) {
        const arg0 = node.arguments[0];
        if (arg0 === undefined) {
          pushViolation(
            violations,
            fileRel,
            "import()",
            "import() requires a string literal specifier",
          );
        } else {
          const inner = unwrapExpression(arg0);
          if (!ts.isStringLiteralLike(inner)) {
            pushViolation(
              violations,
              fileRel,
              "import()",
              "import() only allowed with a string literal specifier (no concatenation or template expressions)",
            );
          } else if (PROCESS_MODULE_SPECIFIERS.has(inner.text)) {
            pushViolation(
              violations,
              fileRel,
              "process",
              `import(${JSON.stringify(inner.text)}) is forbidden`,
            );
          }
          // else: literal string that is not process / node:process — allowed
        }
      }

      const name = calleeName(node);
      if (name === "require") {
        pushViolation(
          violations,
          fileRel,
          "require",
          "require is forbidden in product ESM sources",
        );
      }
      if (name === "createRequire") {
        pushViolation(
          violations,
          fileRel,
          "createRequire",
          "createRequire is forbidden in product sources",
        );
      }
      if (name === "eval") {
        pushViolation(
          violations,
          fileRel,
          "eval",
          "eval is forbidden in product sources",
        );
      }
      if (name === "Function") {
        pushViolation(
          violations,
          fileRel,
          "Function",
          "Function is forbidden in product sources",
        );
      }

      // Any call arg that unwraps to literal "process" | "node:process"
      for (const arg of node.arguments) {
        const key = staticStringKey(arg);
        if (key !== undefined && PROCESS_MODULE_SPECIFIERS.has(key)) {
          pushViolation(
            violations,
            fileRel,
            "process",
            `call argument ${JSON.stringify(key)} is forbidden`,
          );
        }
      }
    }

    // new Function(...)
    if (ts.isNewExpression(node)) {
      const ctor = unwrapExpression(node.expression);
      if (ts.isIdentifier(ctor) && ctor.text === "Function") {
        pushViolation(
          violations,
          fileRel,
          "Function",
          "new Function is forbidden in product sources",
        );
      }
      if (
        ts.isPropertyAccessExpression(ctor) &&
        ctor.name.text === "Function" &&
        isGlobalObjectId(ctor.expression)
      ) {
        pushViolation(
          violations,
          fileRel,
          "Function",
          "new Function is forbidden in product sources",
        );
      }
    }

    // module.createRequire / *.createRequire / ["createRequire"]
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "createRequire"
    ) {
      pushViolation(
        violations,
        fileRel,
        "createRequire",
        "createRequire is forbidden in product sources",
      );
    }
    if (ts.isElementAccessExpression(node)) {
      const key = staticStringKey(node.argumentExpression);
      if (key === "createRequire") {
        pushViolation(
          violations,
          fileRel,
          "createRequire",
          "createRequire is forbidden in product sources",
        );
      }
    }

    // .constructor on any expression (product never uses it; refuse all)
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "constructor"
    ) {
      pushViolation(
        violations,
        fileRel,
        "constructor",
        ".constructor access is forbidden in product sources",
      );
    }
    if (ts.isElementAccessExpression(node)) {
      const key = staticStringKey(node.argumentExpression);
      if (key === "constructor") {
        pushViolation(
          violations,
          fileRel,
          "constructor",
          ".constructor access is forbidden in product sources",
        );
      }
    }

    // globalThis.process / global["process"] / globalThis.Function / …
    if (ts.isPropertyAccessExpression(node) && isGlobalObjectId(node.expression)) {
      if (FORBIDDEN_GLOBAL_MEMBERS.has(node.name.text)) {
        pushViolation(
          violations,
          fileRel,
          node.name.text,
          `${globalObjectName(node.expression)}.${node.name.text} is forbidden`,
        );
      }
    }
    if (ts.isElementAccessExpression(node) && isGlobalObjectId(node.expression)) {
      const key = staticStringKey(node.argumentExpression);
      if (key === undefined) {
        pushViolation(
          violations,
          fileRel,
          "<dynamic>",
          `${globalObjectName(node.expression)}[...] with a non-literal key is forbidden`,
        );
      } else if (FORBIDDEN_GLOBAL_MEMBERS.has(key)) {
        pushViolation(
          violations,
          fileRel,
          key,
          `${globalObjectName(node.expression)}[${JSON.stringify(key)}] is forbidden`,
        );
      }
    }

    // (a) identifier `process` — member whitelist
    if (isProcessId(node) && !isTypeContext(node)) {
      const parent = node.parent;

      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        const member = parent.name.text;
        if (!PROCESS_MEMBER_WHITELIST.has(member)) {
          pushViolation(
            violations,
            fileRel,
            member,
            `process.${member} is not on the process member whitelist`,
          );
        } else if (member === "env") {
          checkProcessEnvParent(violations, fileRel, allowedKeys, parent);
        }
        // else: whitelisted non-env member — allowed
      } else if (
        ts.isElementAccessExpression(parent) &&
        parent.expression === node
      ) {
        pushViolation(
          violations,
          fileRel,
          staticStringKey(parent.argumentExpression) ?? "<dynamic>",
          "process[...] is forbidden; use non-computed property access",
        );
      } else {
        // process as a value: alias, argument, default, return, destructure, spread…
        // Skip when process is inside `(process as any)` etc. — the outer as-expression
        // parent will re-visit; only flag when the immediate parent (after being the
        // subject of unwrap) still treats process as a value. If parent is as/satisfies/!
        // /paren/type-assertion, the unwrapped parent of that chain is checked when we
        // see process under the outer expression's parent… but visit walks process first.
        // Handle: if process is wrapped, check the outermost unwrap parent's use.
        let outer: ts.Node = node;
        while (
          outer.parent &&
          (ts.isParenthesizedExpression(outer.parent) ||
            ts.isAsExpression(outer.parent) ||
            ts.isSatisfiesExpression(outer.parent) ||
            ts.isNonNullExpression(outer.parent) ||
            ts.isTypeAssertionExpression(outer.parent)) &&
          (outer.parent as ts.AsExpression).expression === outer
        ) {
          outer = outer.parent;
        }
        if (outer !== node) {
          // Re-classify using the wrapped node as the expression position.
          const wrapParent = outer.parent;
          if (
            ts.isPropertyAccessExpression(wrapParent) &&
            wrapParent.expression === outer
          ) {
            const member = wrapParent.name.text;
            if (!PROCESS_MEMBER_WHITELIST.has(member)) {
              pushViolation(
                violations,
                fileRel,
                member,
                `process.${member} is not on the process member whitelist`,
              );
            } else if (member === "env") {
              checkProcessEnvParent(
                violations,
                fileRel,
                allowedKeys,
                wrapParent,
              );
            }
          } else if (
            ts.isElementAccessExpression(wrapParent) &&
            wrapParent.expression === outer
          ) {
            pushViolation(
              violations,
              fileRel,
              staticStringKey(wrapParent.argumentExpression) ?? "<dynamic>",
              "process[...] is forbidden; use non-computed property access",
            );
          } else {
            pushViolation(
              violations,
              fileRel,
              "process",
              "process used as a value is forbidden; only process.<member> (except bare process.env) is allowed",
            );
            if (
              ts.isVariableDeclaration(wrapParent) &&
              wrapParent.initializer === outer &&
              ts.isIdentifier(wrapParent.name)
            ) {
              processAliases.add(wrapParent.name.text);
            }
          }
        } else {
          pushViolation(
            violations,
            fileRel,
            "process",
            "process used as a value is forbidden; only process.<member> (except bare process.env) is allowed",
          );
          if (
            ts.isVariableDeclaration(parent) &&
            parent.initializer === node &&
            ts.isIdentifier(parent.name)
          ) {
            processAliases.add(parent.name.text);
          }
          if (
            ts.isBinaryExpression(parent) &&
            parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            parent.right === node &&
            ts.isIdentifier(parent.left)
          ) {
            processAliases.add(parent.left.text);
          }
          if (
            ts.isParameter(parent) &&
            parent.initializer === node &&
            ts.isIdentifier(parent.name)
          ) {
            processAliases.add(parent.name.text);
          }
        }
      }
    }

    // Track process.env aliases
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "env" &&
      isProcessId(unwrapExpression(node.expression))
    ) {
      const parent = node.parent;
      if (
        ts.isParameter(parent) &&
        parent.initializer === node &&
        ts.isIdentifier(parent.name)
      ) {
        envAliases.add(parent.name.text);
      }
      if (
        ts.isVariableDeclaration(parent) &&
        parent.initializer === node &&
        ts.isIdentifier(parent.name)
      ) {
        envAliases.add(parent.name.text);
      }
      if (
        ts.isBinaryExpression(parent) &&
        parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        parent.right === node &&
        ts.isIdentifier(parent.left)
      ) {
        envAliases.add(parent.left.text);
      }
    }

    // Follow-on: p.env… where p aliases process
    if (ts.isIdentifier(node) && processAliases.has(node.text)) {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        if (parent.name.text === "env") {
          pushViolation(
            violations,
            fileRel,
            "env",
            "access to env through an aliased process binding is forbidden",
          );
        } else {
          pushViolation(
            violations,
            fileRel,
            parent.name.text,
            "access through an aliased process binding is forbidden",
          );
        }
      } else if (
        ts.isElementAccessExpression(parent) &&
        parent.expression === node
      ) {
        pushViolation(
          violations,
          fileRel,
          staticStringKey(parent.argumentExpression) ?? "<dynamic>",
          "access through an aliased process binding is forbidden",
        );
      }
    }

    // Follow-on: env.X / env["X"] where env aliases process.env
    if (ts.isIdentifier(node) && envAliases.has(node.text)) {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        pushViolation(
          violations,
          fileRel,
          parent.name.text,
          "access through an aliased process.env binding is forbidden",
        );
      } else if (
        ts.isElementAccessExpression(parent) &&
        parent.expression === node
      ) {
        pushViolation(
          violations,
          fileRel,
          staticStringKey(parent.argumentExpression) ?? "<dynamic>",
          "access through an aliased process.env binding is forbidden",
        );
      }
    }

    // Destructuring that pulls env from process
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isObjectBindingPattern(node.name)
    ) {
      const init = unwrapExpression(node.initializer);
      if (isProcessId(init)) {
        for (const el of node.name.elements) {
          const key =
            el.propertyName && ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : ts.isIdentifier(el.name)
                ? el.name.text
                : undefined;
          if (key === "env" && ts.isIdentifier(el.name)) {
            envAliases.add(el.name.text);
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(source);
  return violations;
}

/**
 * `__type_tests__` is excluded: tsconfig.build.json exclude + never imported
 * by product modules (only read as files by test/unit/type-tests-inventory).
 * Dist never contains `contracts/__type_tests__`.
 */
export function listSourceFiles(dir: string, exts: readonly string[]): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        if (name === "__type_tests__" || name === "node_modules") continue;
        walk(full);
        continue;
      }
      if (exts.some((ext) => name.endsWith(ext))) out.push(full);
    }
  };
  walk(dir);
  return out;
}

export function scanFile(repoRoot: string, absolutePath: string): EnvAccessViolation[] {
  const fileRel = relativePosix(repoRoot, absolutePath);
  const text = readFileSync(absolutePath, "utf8");
  return scanSource(fileRel, text, scriptKindFor(fileRel));
}

export function scanTree(
  repoRoot: string,
  treeRel: string,
  exts: readonly string[] = SCAN_EXTENSIONS,
): EnvAccessViolation[] {
  const dir = path.join(repoRoot, treeRel);
  const files = listSourceFiles(dir, exts);
  const all: EnvAccessViolation[] = [];
  for (const file of files) {
    all.push(...scanFile(repoRoot, file));
  }
  return all;
}

/** Parse a snippet as if it lived at `fileRel` (for mutant fixtures). */
export function scanSnippet(
  fileRel: string,
  text: string,
): EnvAccessViolation[] {
  return scanSource(fileRel, text, scriptKindFor(fileRel));
}
