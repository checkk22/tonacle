#!/usr/bin/env node
/**
 * Proves harness/|test/ is not a free pass for gitleaks: a newly added fake
 * token under harness/ must still fail detection. Exact fixture values are
 * allowlisted only when path AND value match (see .gitleaks.toml).
 *
 * "Mutant" killed: a path allowlist that ignores every secret under harness/.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const probeDir = path.join(root, "harness", ".gitleaks-probe");

function fakeToken() {
  // github-pat: ghp_ + exactly 36 alphanumerics (default gitleaks rule).
  return ["ghp", "_", "gitleaksProbeTokenShouldFailCI000001"].join("");
}

function gitleaks(args) {
  return spawnSync("gitleaks", args, {
    encoding: "utf8",
    cwd: root,
  });
}

if (spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status !== 0) {
  console.error("gitleaks binary is required on PATH");
  process.exit(2);
}

mkdirSync(probeDir, { recursive: true });
const planted = path.join(probeDir, "planted.ts");
writeFileSync(
  planted,
  `/** ephemeral gitleaks probe — deleted after the check */\nexport const PROBE = "${fakeToken()}";\n`,
);

try {
  const report = path.join(mkdtempSync(path.join(tmpdir(), "tonacle-gitleaks-")), "report.json");
  const r = gitleaks([
    "detect",
    "--source",
    ".",
    "--no-git",
    "--config",
    path.join(root, ".gitleaks.toml"),
    "--report-format",
    "json",
    "--report-path",
    report,
    "--exit-code",
    "1",
  ]);
  if (r.status === 0) {
    console.error("FAIL: gitleaks exited 0 after planting a fake token under harness/");
    process.exit(1);
  }
  let findings;
  try {
    findings = JSON.parse(
      // report may be empty on some versions when no structured findings
      spawnSync("cat", [report], { encoding: "utf8" }).stdout || "[]",
    );
  } catch {
    console.error("FAIL: gitleaks did not write a parseable report");
    process.exit(1);
  }
  const hit = (Array.isArray(findings) ? findings : []).some(
    (f) =>
      String(f.File ?? "").includes("harness/.gitleaks-probe/") &&
      String(f.Secret ?? "").includes("gitleaksProbeTokenShouldFailCI"),
  );
  if (!hit && !`${r.stdout}\n${r.stderr}`.includes("gitleaksProbeTokenShouldFailCI")) {
    console.error("FAIL: planted harness/ token was not reported by gitleaks");
    console.error(r.stdout);
    console.error(r.stderr);
    process.exit(1);
  }
  console.log("ok: gitleaks fails on a new fake token under harness/ (no path free pass)");
} finally {
  rmSync(probeDir, { recursive: true, force: true });
}
