#!/usr/bin/env node
/**
 * Production build must never emit harness/ (or its test keys) into dist/.
 * Run after `npm run build` and before `npm run build:harness`.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const banned = path.join(dist, "harness");

function walk(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, acc);
    else acc.push(path.relative(root, p));
  }
  return acc;
}

if (existsSync(banned)) {
  const files = walk(banned);
  console.error("FAIL: production dist/ contains harness/ — product build must exclude it:");
  for (const f of files.slice(0, 50)) console.error(`  ${f}`);
  process.exit(1);
}

const leaked = walk(dist).filter(
  (f) => f.includes(`${path.sep}harness${path.sep}`) || /(^|\/)harness(\/|$)/.test(f),
);
if (leaked.length > 0) {
  console.error("FAIL: harness-related paths under dist/:");
  for (const f of leaked) console.error(`  ${f}`);
  process.exit(1);
}

if (!existsSync(path.join(dist, "src", "cli.js"))) {
  console.error("FAIL: missing dist/src/cli.js after production build");
  process.exit(1);
}

console.log("ok: dist/ has no harness/ after production build");
