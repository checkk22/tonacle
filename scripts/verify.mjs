#!/usr/bin/env node
/**
 * verify: typecheck + lint + unit + harness against the product binary +
 * conformant fixture + mutation matrix (each mutant fails its target scenarios).
 *
 * Local gate stays serial and complete. Each mutant runs only its declared
 * detecting scenarios (see scripts/mutation-matrix.mjs).
 *
 * TONACLE_BIN is respected when set; otherwise defaults to dist/src/cli.js.
 * It is overridden per fixture vault.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MUTANTS, validateMutationMatrix } from "./mutation-matrix.mjs";
import { runMutants } from "./run-mutants.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(label, command, args, env = {}) {
  process.stdout.write(`\n==> ${label}\n`);
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...env },
    shell: false,
  });
  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  return result.status ?? 1;
}

const productBin = path.join(root, "dist/src/cli.js");
const conformantBin = path.join(root, "dist/harness/fixtures/vaults/conformant/cli.js");

const matrixCheck = validateMutationMatrix(root);
if (!matrixCheck.ok) {
  process.stdout.write("\n==> mutation matrix validation\n");
  for (const err of matrixCheck.errors) console.error(`  ${err}`);
  process.exit(1);
}

if (run("harness sources are .ts only", "node", ["scripts/assert-harness-ts.mjs"]) !== 0) {
  process.exit(1);
}

if (run("build (product only)", "npm", ["run", "build"]) !== 0) process.exit(1);
// `npm run build` already runs assert-no-harness-in-dist.mjs

if (!existsSync(productBin)) {
  console.error(`missing ${productBin}`);
  process.exit(1);
}

if (run("build:harness (fixtures / mutants only)", "npm", ["run", "build:harness"]) !== 0) {
  process.exit(1);
}
if (!existsSync(conformantBin)) {
  console.error(`missing ${conformantBin}`);
  process.exit(1);
}

if (run("typecheck", "npm", ["run", "typecheck"]) !== 0) process.exit(1);
if (run("lint", "npm", ["run", "lint"]) !== 0) process.exit(1);
if (run("unit tests (contracts, migrations, lint boundaries)", "npm", ["run", "test:unit"]) !== 0) {
  process.exit(1);
}

const defaultBin = process.env.TONACLE_BIN
  ? path.isAbsolute(process.env.TONACLE_BIN)
    ? process.env.TONACLE_BIN
    : path.resolve(root, process.env.TONACLE_BIN)
  : productBin;

const productStatus = run(
  `harness vs ${path.relative(root, defaultBin)} (must pass)`,
  "npm",
  ["run", "harness"],
  { TONACLE_BIN: defaultBin },
);
if (productStatus !== 0) {
  console.error("harness failed against the binary under test");
  process.exit(productStatus);
}

const confStatus = run(
  "harness vs conformant fixture",
  "npm",
  ["run", "harness"],
  { TONACLE_BIN: conformantBin },
);
if (confStatus !== 0) {
  console.error("conformant vault failed the harness — fix fixture or scenarios");
  process.exit(confStatus);
}

process.stdout.write("\n==> mutation matrix (serial, targeted scenarios)\n");
const matrix = runMutants([...MUTANTS], { failFast: true });

const artifacts = path.join("/opt/cursor/artifacts");
try {
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(
    path.join(artifacts, "mutation-matrix.json"),
    `${JSON.stringify({ product: "PASS", conformant: "PASS", mutants: matrix }, null, 2)}\n`,
  );
} catch {
  // optional
}

process.stdout.write("\nmutation matrix summary\n");
for (const row of matrix) {
  process.stdout.write(
    `  ${row.mutant} → ${row.scenarios.join(",")} failed (${row.failedScenario}) reason=${row.reason}\n`,
  );
}

process.stdout.write(
  "\nverify OK: typecheck+lint+unit green; product scenarios passed; conformant passed; each mutant hit its target scenarios for the expected reason.\n",
);
