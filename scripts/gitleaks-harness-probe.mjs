#!/usr/bin/env node
/**
 * Proves harness/ is not a free pass for gitleaks: a newly added fake token
 * under harness/ must fail detection (fingerprints in .gitleaksignore are
 * exact findings only — not path allowlists).
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const probeDir = path.join(root, "harness", ".gitleaks-probe");
const probeFile = path.join(probeDir, "fake-token-probe.ts");

/** Built at runtime so this script file itself is not a durable finding. */
function fakeToken() {
  return ["ghp", "_", "gitleaksProbeTokenShouldFailCI", "0000000001"].join("");
}

function gitleaks(args) {
  return spawnSync("gitleaks", args, {
    cwd: root,
    encoding: "utf8",
  });
}

if (spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status !== 0) {
  console.error("gitleaks binary is required on PATH");
  process.exit(1);
}

rmSync(probeDir, { recursive: true, force: true });
mkdirSync(probeDir, { recursive: true, mode: 0o700 });
writeFileSync(
  probeFile,
  `/** ephemeral gitleaks probe — deleted after the check */\nexport const PROBE = "${fakeToken()}";\n`,
  { mode: 0o600 },
);

try {
  const report = path.join(mkdtempSync(path.join(tmpdir(), "tonacle-gitleaks-")), "report.json");
  const r = gitleaks([
    "detect",
    "--source",
    root,
    "--no-git",
    "--config",
    path.join(root, ".gitleaks.toml"),
    "--report-path",
    report,
    "--report-format",
    "json",
    "--exit-code",
    "1",
  ]);
  if (r.status === 0) {
    console.error("FAIL: gitleaks exited 0 after planting a fake token under harness/");
    console.error(r.stdout);
    console.error(r.stderr);
    process.exit(1);
  }
  if (!existsSync(report)) {
    console.error("FAIL: gitleaks did not write a report");
    process.exit(1);
  }
  const findings = JSON.parse(readFileSync(report, "utf8"));
  const hit = findings.some(
    (f) =>
      String(f.File ?? "").includes("harness/.gitleaks-probe/") &&
      String(f.Secret ?? "").includes("gitleaksProbeTokenShouldFailCI"),
  );
  if (!hit) {
    console.error("FAIL: planted harness/ token was not reported by gitleaks");
    console.error(JSON.stringify(findings.slice(0, 10), null, 2));
    process.exit(1);
  }
  console.log("ok: gitleaks fails on a new fake token under harness/ (no path free pass)");
} finally {
  rmSync(probeDir, { recursive: true, force: true });
}
