#!/usr/bin/env node
/**
 * Single entrypoint: typecheck + lint + harness.
 * Harness scenarios use test.fails — expected failures are OK;
 * an unexpectedly passing scenario fails this command.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(label, command, args) {
  process.stdout.write(`\n==> ${label}\n`);
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    env: process.env,
    shell: false,
  });
  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`\nverify failed at step: ${label} (exit ${result.status})`);
    process.exit(result.status ?? 1);
  }
}

run("build (stub binary)", "npm", ["run", "build"]);

if (!existsSync(path.join(root, "dist/stub/cli.js"))) {
  console.error("dist/stub/cli.js missing after build");
  process.exit(1);
}

if (!process.env.TONACLE_BIN) {
  process.env.TONACLE_BIN = path.join(root, "dist/stub/cli.js");
}

run("typecheck", "npm", ["run", "typecheck"]);
run("lint", "npm", ["run", "lint"]);
run("harness (expected failures via test.fails)", "npm", ["run", "harness"]);

process.stdout.write("\nverify OK: typecheck+lint green; harness scenarios failed as expected.\n");
