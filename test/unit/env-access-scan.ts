/**
 * AST scanner — definitive process / env rules for product sources:
 *
 * (a) Identifier `process` is only allowed as the object of a non-computed
 *     property access whose name is not `env` (`process.stderr`, …). The sole
 *     exception is `process.env.X` / `process.env["X"]` with a string/identifier
 *     literal key on that file's whitelist. Any other use of `process` as a
 *     value is refused (alias, argument, default, return, destructure, spread,
 *     `process[...]`).
 * (b) `.process` / `["process"]` on globalThis|global|self|window, any import
 *     from `process` / `node:process`, and `require("process"|"node:process")`
 *     are refused.
 * (c) `import.meta.env` is refused.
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

const PROCESS_MODULE_SPECIFIERS = new Set(["process", "node:process"]);
const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "global", "self", "window"]);

function relativePosix(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function whitelistKeysFor(fileRel: string): Set<string> {
  const normalized = fileRel
    .replace(/^dist\/src\//, "")
    .replace(/^src\//, "")
    .replace(/\.js$/, ".ts");
  const keys = new Set<string>();
  for (const entry of ENV_WHITELIST) {
    if (entry.file === normalized || entry.file === fileRel) {
      keys.add(entry.variable);
    }
  }
  return keys;
}

function staticStringKey(node: ts.Expression | undefined): string | undefined {
  if (node !== undefined && ts.isStringLiteralLike(node)) return node.text;
  return undefined;
}

function isProcessId(node: ts.Node): node is ts.Identifier {
  return ts.isIdentifier(node) && node.text === "process";
}

function isGlobalObjectId(node: ts.Node): boolean {
  return ts.isIdentifier(node) && GLOBAL_OBJECT_NAMES.has(node.text);
}

/** Skip type-only mentions (`type X = typeof process`). */
function isTypeContext(node: ts.Node): boolean {
  let cur: ts.Node = node;
  while (cur.parent) {
    const parent: ts.Node = cur.parent;
    if (ts.isTypeQueryNode(parent) && parent.exprName === cur) return true;
    if (ts.isTypeNode(parent)) return true;
    if (ts.isImportDeclaration(parent) && parent.importClause?.isTypeOnly) return true;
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

function requireSpecifier(node: ts.CallExpression): string | undefined {
  const callee = node.expression;
  if (!(ts.isIdentifier(callee) && callee.text === "require")) return undefined;
  if (node.arguments.length < 1) return undefined;
  const arg = node.arguments[0];
  if (arg && ts.isStringLiteralLike(arg)) return arg.text;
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

    // (b) import … from "process" | "node:process"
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

    // (b) require("process") | require("node:process")
    if (ts.isCallExpression(node)) {
      const spec = requireSpecifier(node);
      if (spec !== undefined && PROCESS_MODULE_SPECIFIERS.has(spec)) {
        pushViolation(
          violations,
          fileRel,
          "process",
          `require(${JSON.stringify(spec)}) is forbidden`,
        );
      }
    }

    // (b) globalThis.process / global["process"] / …
    if (ts.isPropertyAccessExpression(node) && node.name.text === "process") {
      if (isGlobalObjectId(node.expression)) {
        pushViolation(
          violations,
          fileRel,
          "process",
          `${(node.expression as ts.Identifier).text}.process is forbidden`,
        );
      }
    }
    if (ts.isElementAccessExpression(node) && isGlobalObjectId(node.expression)) {
      const key = staticStringKey(node.argumentExpression);
      if (key === "process") {
        pushViolation(
          violations,
          fileRel,
          "process",
          `${(node.expression as ts.Identifier).text}["process"] is forbidden`,
        );
      }
    }

    // (a) identifier `process`
    if (isProcessId(node) && !isTypeContext(node)) {
      const parent = node.parent;

      // process.X (non-computed)
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        if (parent.name.text === "env") {
          checkProcessEnvParent(violations, fileRel, allowedKeys, parent);
        }
        // else process.stderr / process.exit / … — allowed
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

    // Track process.env aliases (default param / const env = process.env) for follow-on access.
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "env" &&
      isProcessId(node.expression)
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

    // Destructuring that pulls env (or anything) from process — process as value
    // already flagged when initializer is the identifier; also flag env extract.
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isObjectBindingPattern(node.name)
    ) {
      if (isProcessId(node.initializer)) {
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
  const scriptKind = absolutePath.endsWith(".ts")
    ? ts.ScriptKind.TS
    : ts.ScriptKind.JS;
  return scanSource(fileRel, text, scriptKind);
}

export function scanTree(
  repoRoot: string,
  treeRel: string,
  exts: readonly string[],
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
  const kind = fileRel.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return scanSource(fileRel, text, kind);
}
