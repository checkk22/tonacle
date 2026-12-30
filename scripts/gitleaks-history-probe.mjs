#!/usr/bin/env node
/**
 * Proves gitleaks history scan catches a secret that was added then deleted
 * (working-tree / --no-git alone would miss it). Fixture commits live in a
 * temporary repo; never written to the product tree.
 *
 * "Mutant" killed: a detect that only scans the final working tree.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Built at runtime so the contiguous probe value is not in the product tree.
const probeSecret = ["TONACLE_HISTORY_PROBE_SECRET_", "deadbeef", "cafebabe"].join("");
const work = mkdtempSync(path.join(tmpdir(), "tonacle-gitleaks-hist-"));

function git(args, cwd = work) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout.trim();
}

function gitleaks(args, cwd = work) {
  return spawnSync("gitleaks", args, { cwd, encoding: "utf8" });
}

if (spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status !== 0) {
  console.error("gitleaks binary is required on PATH");
  process.exit(2);
}

try {
  git(["init", "-q"]);
  git(["config", "user.email", "probe@tonacle.test"]);
  git(["config", "user.name", "tonacle-history-probe"]);
  writeFileSync(path.join(work, "clean.txt"), "ok\n");
  git(["add", "clean.txt"]);
  git(["commit", "-qm", "base"]);
  const base = git(["rev-parse", "HEAD"]);

  writeFileSync(path.join(work, "leaked.txt"), `${probeSecret}\n`);
  git(["add", "leaked.txt"]);
  git(["commit", "-qm", "add probe secret"]);

  writeFileSync(path.join(work, "leaked.txt"), "cleaned\n");
  git(["add", "leaked.txt"]);
  git(["commit", "-qm", "delete probe secret"]);
  const head = git(["rev-parse", "HEAD"]);

  const config = path.join(root, ".gitleaks.toml");
  copyFileSync(config, path.join(work, ".gitleaks.toml"));

  // Working tree alone must NOT see the deleted secret (mutant of history-blind CI).
  const treeOnly = gitleaks([
    "detect",
    "--source",
    ".",
    "--no-git",
    "--config",
    ".gitleaks.toml",
    "--exit-code",
    "1",
  ]);
  if (treeOnly.status !== 0) {
    console.error("FAIL: working-tree scan unexpectedly found a leak after deletion");
    console.error(treeOnly.stdout);
    console.error(treeOnly.stderr);
    process.exit(1);
  }

  const history = gitleaks([
    "detect",
    "--source",
    ".",
    "--log-opts",
    `${base}..${head}`,
    "--config",
    ".gitleaks.toml",
    "--exit-code",
    "1",
    "-v",
  ]);
  if (history.status === 0) {
    console.error("FAIL: history scan missed a secret that was added then deleted");
    console.error(history.stdout);
    console.error(history.stderr);
    process.exit(1);
  }
  const blob = `${history.stdout}\n${history.stderr}`;
  if (!blob.includes(probeSecret) && !blob.includes("tonacle-history-probe")) {
    console.error("FAIL: history scan failed for another reason, not the probe secret");
    console.error(blob);
    process.exit(1);
  }

  console.log(
    "ok: gitleaks history scan catches a secret added then deleted (working-tree-only would miss it)",
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
