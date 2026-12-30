/**
 * AST scanner: the only allowed env form in product sources is a direct
 * `process.env.X` / `process.env["X"]` whose literal key is whitelisted for
 * that file. Targets `process.env` and `import.meta.env` only — other
 * `process.*` members (stderr, exit, getuid, …) stay allowed. Bracket access
 * `process[...]` is refused when the key is `"env"` or non-literal.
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

function isProcessIdentifier(node: ts.Node, processNames: ReadonlySet<string>): boolean {
  return ts.isIdentifier(node) && processNames.has(node.text);
}

function isProcessEnvAccess(
  node: ts.Node,
  processNames: ReadonlySet<string>,
): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    return (
      node.name.text === "env" &&
      isProcessIdentifier(node.expression, processNames)
    );
  }
  if (ts.isElementAccessExpression(node)) {
    const arg = node.argumentExpression;
    return (
      isProcessIdentifier(node.expression, processNames) &&
      arg !== undefined &&
      ts.isStringLiteralLike(arg) &&
      arg.text === "env"
    );
  }
  return false;
}

/** String-literal property key only — identifiers count as computed. */
function staticStringKey(node: ts.Expression | undefined): string | undefined {
  if (node !== undefined && ts.isStringLiteralLike(node)) return node.text;
  return undefined;
}

function relativePosix(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function whitelistKeysFor(fileRel: string): Set<string> {
  // dist emits cli.js for src/cli.ts — match by basename stem under the same
  // relative directory once the src/ or dist/src/ prefix is stripped.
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

function collectProcessBindings(source: ts.SourceFile): Set<string> {
  const names = new Set<string>(["process"]);
  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;
    if (!ts.isStringLiteralLike(stmt.moduleSpecifier)) continue;
    if (!PROCESS_MODULE_SPECIFIERS.has(stmt.moduleSpecifier.text)) continue;
    const clause = stmt.importClause;
    if (clause.name) names.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) {
      names.add(bindings.name.text);
    }
  }
  return names;
}

function pushViolation(
  out: EnvAccessViolation[],
  file: string,
  variable: string,
  reason: string,
): void {
  out.push({ file, variable, reason });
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
  const processNames = collectProcessBindings(source);
  const allowedKeys = whitelistKeysFor(fileRel);
  /** Identifiers bound to the env object (aliases of process.env). */
  const envAliases = new Set<string>();

  const visit = (node: ts.Node): void => {
    // import.meta.env (and import.meta.env.X)
    if (ts.isPropertyAccessExpression(node) && node.name.text === "env") {
      if (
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
    }

    // import { env } from "process" | "node:process"
    if (ts.isImportDeclaration(node) && node.importClause?.namedBindings) {
      if (
        ts.isStringLiteralLike(node.moduleSpecifier) &&
        PROCESS_MODULE_SPECIFIERS.has(node.moduleSpecifier.text) &&
        ts.isNamedImports(node.importClause.namedBindings)
      ) {
        for (const el of node.importClause.namedBindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (imported === "env") {
            pushViolation(
              violations,
              fileRel,
              "env",
              `import of env from ${node.moduleSpecifier.text} is forbidden`,
            );
            envAliases.add(el.name.text);
          }
        }
      }
    }

    // process[key] — only "env" or a non-literal key is refused; process["stderr"] ok.
    if (
      ts.isElementAccessExpression(node) &&
      isProcessIdentifier(node.expression, processNames)
    ) {
      const key = staticStringKey(node.argumentExpression);
      if (key === undefined) {
        pushViolation(
          violations,
          fileRel,
          "<dynamic>",
          "process[computed] is forbidden (could resolve to env)",
        );
      } else if (key === "env") {
        // Handled below as process.env access (bare / keyed).
      }
    }

    // Reflect.get(process, …) mirrors process[…] for env reachability only.
    if (ts.isCallExpression(node) && node.expression) {
      const callee = node.expression;
      const isReflectGet =
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "Reflect" &&
        callee.name.text === "get";
      if (isReflectGet && node.arguments.length >= 1) {
        const target = node.arguments[0];
        if (target && isProcessIdentifier(target, processNames)) {
          const key = staticStringKey(node.arguments[1]);
          if (key === undefined) {
            pushViolation(
              violations,
              fileRel,
              "<dynamic>",
              "Reflect.get(process, computed) is forbidden (could resolve to env)",
            );
          } else if (key === "env") {
            pushViolation(
              violations,
              fileRel,
              "env",
              'Reflect.get(process, "env") is forbidden',
            );
          }
        }
        if (target && isProcessEnvAccess(target, processNames)) {
          pushViolation(
            violations,
            fileRel,
            staticStringKey(node.arguments[1]) ?? "<dynamic>",
            "Reflect.get(process.env, …) is forbidden",
          );
        }
      }

      // Object.keys/entries/values(process.env)
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "Object" &&
        (callee.name.text === "keys" ||
          callee.name.text === "entries" ||
          callee.name.text === "values") &&
        node.arguments[0] &&
        isProcessEnvAccess(node.arguments[0], processNames)
      ) {
        pushViolation(
          violations,
          fileRel,
          "env",
          `Object.${callee.name.text}(process.env) is forbidden`,
        );
      }
    }

    // Destructuring: const { env } = process  /  const { X } = process.env
    if (ts.isVariableDeclaration(node) && node.initializer && node.name) {
      if (
        ts.isObjectBindingPattern(node.name) &&
        isProcessIdentifier(node.initializer, processNames)
      ) {
        for (const el of node.name.elements) {
          if (!el.name || !ts.isIdentifier(el.name)) continue;
          const key = (el.propertyName && ts.isIdentifier(el.propertyName)
            ? el.propertyName.text
            : el.name.text);
          if (key === "env") {
            pushViolation(
              violations,
              fileRel,
              "env",
              "destructuring env from process is forbidden",
            );
            envAliases.add(el.name.text);
          }
        }
      }
      if (
        ts.isObjectBindingPattern(node.name) &&
        isProcessEnvAccess(node.initializer, processNames)
      ) {
        for (const el of node.name.elements) {
          const key =
            el.propertyName && ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : ts.isIdentifier(el.name)
                ? el.name.text
                : "<dynamic>";
          pushViolation(
            violations,
            fileRel,
            key,
            "destructuring process.env is forbidden",
          );
        }
      }
      // Alias / store: const x = process.env
      if (
        ts.isIdentifier(node.name) &&
        isProcessEnvAccess(node.initializer, processNames)
      ) {
        pushViolation(
          violations,
          fileRel,
          "env",
          "storing or aliasing process.env is forbidden",
        );
        envAliases.add(node.name.text);
      }
    }

    // Default param: function f(env = process.env)
    if (ts.isParameter(node) && node.initializer) {
      if (isProcessEnvAccess(node.initializer, processNames)) {
        pushViolation(
          violations,
          fileRel,
          "env",
          "default-parameter binding of process.env is forbidden",
        );
        if (ts.isIdentifier(node.name)) envAliases.add(node.name.text);
      }
    }

    // Assignment: x = process.env
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (isProcessEnvAccess(node.right, processNames)) {
        pushViolation(
          violations,
          fileRel,
          "env",
          "assigning process.env is forbidden",
        );
        if (ts.isIdentifier(node.left)) envAliases.add(node.left.text);
      }
    }

    // Spread: { ...process.env } / [ ...process.env ]
    if (
      (ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) &&
      isProcessEnvAccess(node.expression, processNames)
    ) {
      pushViolation(
        violations,
        fileRel,
        "env",
        "spreading process.env is forbidden",
      );
    }

    // Return process.env
    if (ts.isReturnStatement(node) && node.expression) {
      if (isProcessEnvAccess(node.expression, processNames)) {
        pushViolation(
          violations,
          fileRel,
          "env",
          "returning process.env is forbidden",
        );
      }
    }

    // Direct allowed form: process.env.X / process.env["X"]
    // Or forbidden bare / dynamic / bracket-env forms.
    if (isProcessEnvAccess(node, processNames)) {
      const parent = node.parent;
      let handled = false;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        const key = parent.name.text;
        if (!allowedKeys.has(key)) {
          pushViolation(
            violations,
            fileRel,
            key,
            allowedKeys.size === 0
              ? "process.env access is not whitelisted for this file"
              : `process.env.${key} is not on the whitelist for this file`,
          );
        }
        handled = true;
      } else if (
        ts.isElementAccessExpression(parent) &&
        parent.expression === node
      ) {
        const key = staticStringKey(parent.argumentExpression);
        if (key === undefined) {
          pushViolation(
            violations,
            fileRel,
            "<dynamic>",
            "dynamic process.env key is forbidden",
          );
        } else if (!allowedKeys.has(key)) {
          pushViolation(
            violations,
            fileRel,
            key,
            allowedKeys.size === 0
              ? "process.env access is not whitelisted for this file"
              : `process.env[${JSON.stringify(key)}] is not on the whitelist for this file`,
          );
        }
        handled = true;
      }
      if (!handled) {
        // Bare process.env / process["env"] as a value (arg, default already
        // flagged above — still record for call sites etc.).
        const already =
          (ts.isParameter(parent) && parent.initializer === node) ||
          (ts.isVariableDeclaration(parent) && parent.initializer === node) ||
          (ts.isBinaryExpression(parent) && parent.right === node) ||
          (ts.isReturnStatement(parent) && parent.expression === node) ||
          ts.isSpreadElement(parent) ||
          ts.isSpreadAssignment(parent) ||
          (ts.isCallExpression(parent) &&
            parent.arguments.some((a) => a === node) &&
            ts.isPropertyAccessExpression(parent.expression) &&
            ts.isIdentifier(parent.expression.expression) &&
            parent.expression.expression.text === "Object");
        if (!already) {
          pushViolation(
            violations,
            fileRel,
            "env",
            "bare process.env reference is forbidden; only process.env.KEY or process.env[\"KEY\"] on the whitelist is allowed",
          );
        }
      }
    }

    // Use of an env alias: env["X"] / env.X
    if (ts.isIdentifier(node) && envAliases.has(node.text)) {
      const parent = node.parent;
      if (
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node
      ) {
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
