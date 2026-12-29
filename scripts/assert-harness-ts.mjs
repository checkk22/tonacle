#!/usr/bin/env node
/**
 * harness/ accepts only plain .ts source files. Any other file (other code
 * extensions, .d.ts, symlinks) fails the gate, because ESLint and tsc only
 * cover .ts there.
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const harnessRoot = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, "harness");

function walk(dir, bad) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, bad);
    else if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) {
      bad.push(full);
    }
  }
  return bad;
}

const bad = walk(harnessRoot, []);
if (bad.length > 0) {
  console.error("harness/ accepts only .ts source files; forbidden files:");
  for (const f of bad) console.error(`  ${path.relative(root, f)}`);
  process.exit(1);
}
