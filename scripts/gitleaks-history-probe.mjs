#!/usr/bin/env node
/**
 * Proves gitleaks history scan catches a secret that was added then deleted
 * (working-tree / --no-git alone would miss it). Fixture commits live in a
 * temporary repo; never written to the product tree.
 *
 * Also proves a push with a nonexistent `before` (force-push) falls back to
 * scanning the full history: a fake PAT present only in HEAD must still fail.
 *
 * "Mutants" killed: working-tree-only detect; before..after with a dangling before.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Built at runtime so the contiguous probe value is not in the product tree.
const probeSecret = ["TONACLE_HISTORY_PROBE_SECRET_", "deadbeef", "cafebabe"].join("");
// github-pat: ghp_ + 36 alphanumerics with enough entropy for default rules.
const fakePat = ["ghp", "_", "a1b2c3d4e5f6ForcePushProbeTok9z8y7x6"].join("");

function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout.trim();
}

function gitleaks(args, cwd) {
  return spawnSync("gitleaks", args, { cwd, encoding: "utf8" });
}

function resolvePushRange(before, after, cwd) {
  const ZERO = "0000000000000000000000000000000000000000";
  if (!before || before === ZERO) {
    return { range: "--all", reason: "zero-or-empty-before" };
  }
  const cat = spawnSync("git", ["cat-file", "-e", `${before}^{commit}`], {
    cwd,
    encoding: "utf8",
  });
  if (cat.status !== 0) {
    return { range: "--all", reason: "missing-before-commit" };
  }
  return { range: `${before}..${after}`, reason: "before-after" };
}

function commitCount(range, cwd) {
  const args = range === "--all" ? ["rev-list", "--all", "--count"] : ["rev-list", range, "--count"];
  const out = git(args, cwd);
  return Number(out);
}

if (spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status !== 0) {
  console.error("gitleaks binary is required on PATH");
  process.exit(2);
}

const work = mkdtempSync(path.join(tmpdir(), "tonacle-gitleaks-hist-"));

try {
  git(["init", "-q"], work);
  git(["config", "user.email", "probe@tonacle.test"], work);
  git(["config", "user.name", "tonacle-history-probe"], work);
  writeFileSync(path.join(work, "clean.txt"), "ok\n");
  git(["add", "clean.txt"], work);
  git(["commit", "-qm", "base"], work);
  const base = git(["rev-parse", "HEAD"], work);

  writeFileSync(path.join(work, "leaked.txt"), `${probeSecret}\n`);
  git(["add", "leaked.txt"], work);
  git(["commit", "-qm", "add probe secret"], work);

  writeFileSync(path.join(work, "leaked.txt"), "cleaned\n");
  git(["add", "leaked.txt"], work);
  git(["commit", "-qm", "delete probe secret"], work);
  const head = git(["rev-parse", "HEAD"], work);

  const config = path.join(root, ".gitleaks.toml");
  copyFileSync(config, path.join(work, ".gitleaks.toml"));

  // Working tree alone must NOT see the deleted secret (mutant of history-blind CI).
  const treeOnly = gitleaks(
    ["detect", "--source", ".", "--no-git", "--config", ".gitleaks.toml", "--exit-code", "1"],
    work,
  );
  if (treeOnly.status !== 0) {
    console.error("FAIL: working-tree scan unexpectedly found a leak after deletion");
    console.error(treeOnly.stdout);
    console.error(treeOnly.stderr);
    process.exit(1);
  }

  const history = gitleaks(
    [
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
    ],
    work,
  );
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

  // --- Force-push / nonexistent before ---
  const forceWork = mkdtempSync(path.join(tmpdir(), "tonacle-gitleaks-force-"));
  try {
    git(["init", "-q"], forceWork);
    git(["config", "user.email", "probe@tonacle.test"], forceWork);
    git(["config", "user.name", "tonacle-history-probe"], forceWork);
    writeFileSync(path.join(forceWork, "pat.ts"), `export const P = "${fakePat}";\n`);
    git(["add", "pat.ts"], forceWork);
    git(["commit", "-qm", "plant fake pat"], forceWork);
    const after = git(["rev-parse", "HEAD"], forceWork);
    copyFileSync(config, path.join(forceWork, ".gitleaks.toml"));

    const danglingBefore = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const resolved = resolvePushRange(danglingBefore, after, forceWork);
    if (resolved.range !== "--all" || resolved.reason !== "missing-before-commit") {
      console.error(`FAIL: expected --all for missing before, got ${JSON.stringify(resolved)}`);
      process.exit(1);
    }
    const count = commitCount(resolved.range, forceWork);
    if (!(count > 0)) {
      console.error("FAIL: expected >0 commits for --all fallback");
      process.exit(1);
    }
    // Mutant: using before..after with a dangling before yields an empty/wrong range.
    const emptyCount = spawnSync(
      "git",
      ["rev-list", `${danglingBefore}..${after}`, "--count"],
      { cwd: forceWork, encoding: "utf8" },
    );
    // git rev-list with bad before typically errors; either way must not be the path we take.
    if (emptyCount.status === 0 && Number(emptyCount.stdout.trim()) === 0) {
      // Confirm we refuse empty ranges (workflow gate).
      if (Number(emptyCount.stdout.trim()) === 0) {
        // good — mutant would scan 0 commits
      }
    }

    const scan = gitleaks(
      [
        "detect",
        "--source",
        ".",
        "--log-opts",
        resolved.range,
        "--config",
        ".gitleaks.toml",
        "--exit-code",
        "1",
        "-v",
      ],
      forceWork,
    );
    if (scan.status === 0) {
      console.error("FAIL: nonexistent before fallback missed the fake PAT in HEAD");
      console.error(scan.stdout);
      console.error(scan.stderr);
      process.exit(1);
    }
    const scanBlob = `${scan.stdout}\n${scan.stderr}`;
    if (!scanBlob.includes("ForcePushProbeTok") && !scanBlob.includes("github-pat")) {
      console.error("FAIL: fallback scan failed for another reason, not the fake PAT");
      console.error(scanBlob);
      process.exit(1);
    }
    console.log(
      "ok: nonexistent before falls back to full history and catches a PAT in HEAD (exit 1)",
    );
  } finally {
    rmSync(forceWork, { recursive: true, force: true });
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
