#!/usr/bin/env node
/**
 * harness/ accepts only .ts source. Any other code extension fails the gate.
 */
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const harnessRoot = path.join(root, "harness");
const forbidden = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".tsx",
  ".mts",
  ".cts",
]);

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else out.push(full);
  }
}

const files = [];
walk(harnessRoot, files);
const bad = files.filter((f) => forbidden.has(path.extname(f)));
if (bad.length > 0) {
  console.error("harness/ accepts only .ts; forbidden code files:");
  for (const f of bad) console.error(`  ${path.relative(root, f)}`);
  process.exit(1);
}
