#!/usr/bin/env node
/**
 * Flatten download-artifact layout into the exact file set the aggregator
 * accepts. Without merge-multiple, GitHub extracts each artifact into a
 * subdirectory named after the artifact:
 *
 *   FROM/mutants-shard-0/mutants-shard-0.json
 *   ...
 *
 * Anything else (extra artifact dir, unexpected artifact name, extra
 * file, nested dir) is an error. CI downloads every artifact (no
 * pattern filter) so an unexpected name cannot hide from this check.
 *
 * Usage:
 *   node scripts/flatten-mutant-artifacts.mjs --from DIR --to DIR
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { MUTANT_SHARD_COUNT } from "./mutation-matrix.mjs";

function parseArgs(argv) {
  let from = null;
  let to = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--from") from = argv[++i];
    else if (a === "--to") to = argv[++i];
    else {
      console.error(`unknown arg: ${a}`);
      process.exit(2);
    }
  }
  if (!from || !to) {
    console.error("missing --from or --to");
    process.exit(2);
  }
  return { from, to };
}

function expectedShardIndexes() {
  return [...Array(MUTANT_SHARD_COUNT).keys()];
}

function main() {
  const { from, to } = parseArgs(process.argv.slice(2));
  const errors = [];
  const expectedDirs = expectedShardIndexes().map((i) => `mutants-shard-${i}`);
  const expectedDirSet = new Set(expectedDirs);

  if (!existsSync(from) || !lstatSync(from).isDirectory()) {
    console.error(`download dir missing: ${from}`);
    process.exit(1);
  }

  const entries = readdirSync(from, { withFileTypes: true });
  const found = [];
  for (const ent of entries) {
    found.push(ent.name);
    if (!ent.isDirectory()) {
      errors.push(`unexpected non-directory in download layout: ${ent.name}`);
      continue;
    }
    if (!expectedDirSet.has(ent.name)) {
      errors.push(`unexpected artifact directory: ${ent.name}`);
    }
  }

  for (const dirName of expectedDirs) {
    const shardDir = path.join(from, dirName);
    if (!existsSync(shardDir) || !lstatSync(shardDir).isDirectory()) {
      errors.push(`missing artifact directory: ${dirName}`);
      continue;
    }
    const inner = readdirSync(shardDir, { withFileTypes: true });
    const expectedFile = `${dirName}.json`;
    if (inner.length !== 1) {
      errors.push(
        `${dirName}: expected exactly ${expectedFile}, found ${inner.map((e) => e.name).join(", ") || "(empty)"}`,
      );
      continue;
    }
    const only = inner[0];
    if (!only.isFile() || only.name !== expectedFile) {
      errors.push(
        `${dirName}: expected exactly regular file ${expectedFile}, found ${only.name}`,
      );
    }
  }

  if (errors.length > 0) {
    console.error("flatten FAILED:");
    for (const e of errors) console.error(`  - ${e}`);
    console.error(`found: ${found.sort().join(", ") || "(none)"}`);
    process.exit(1);
  }

  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  for (const dirName of expectedDirs) {
    copyFileSync(
      path.join(from, dirName, `${dirName}.json`),
      path.join(to, `${dirName}.json`),
    );
  }
  process.stdout.write(
    `flatten OK: ${expectedDirs.length} shard files -> ${to}\n`,
  );
}

main();
