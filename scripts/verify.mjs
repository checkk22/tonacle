#!/usr/bin/env node
/**
 * verify: typecheck + lint + harness against stub (expected fails) +
 * conformant fixture (expected pass) + mutation matrix (each mutant fails its target).
 *
 * TONACLE_BIN is respected when set; otherwise defaults to the stub for the
 * expected-failure harness pass, and is overridden per mutation vault.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

function runCapture(command, args, env = {}) {
  return spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
    shell: false,
  });
}

const stubBin = path.join(root, "dist/stub/cli.js");
const conformantBin = path.join(root, "dist/harness/fixtures/vaults/conformant/cli.js");

/**
 * Each mutant must make the suite fail AND specifically fail its target scenario
 * for the expected reason (matched against vitest JSON failureMessages).
 */
const MUTANTS = [
  {
    id: "ingest-200-no-store",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-200-no-store/cli.js",
    target: "A e2e",
    reasonIncludes: ["aggregate", "mismatch"],
  },
  {
    id: "constant-zero-aggregate",
    bin: "dist/harness/fixtures/vaults/mutants/constant-zero-aggregate/cli.js",
    target: "B2",
    reasonIncludes: ["aggregate", "mismatch"],
  },
  {
    id: "no-encryption",
    bin: "dist/harness/fixtures/vaults/mutants/no-encryption/cli.js",
    target: "B2",
    reasonIncludes: ["SQLite header", "plaintext", "encryption", "plain SQLite"],
  },
  {
    id: "audit-sha256-no-hmac",
    bin: "dist/harness/fixtures/vaults/mutants/audit-sha256-no-hmac/cli.js",
    target: "B5",
    reasonIncludes: ["chain_broken", "verify-audit", "ok=true"],
  },
  {
    id: "non-opaque-denials",
    bin: "dist/harness/fixtures/vaults/mutants/non-opaque-denials/cli.js",
    target: "B3",
    reasonIncludes: ["Opaque denial", "PERMISSION_DENIED", "mismatch"],
  },
  {
    id: "canary-leak",
    bin: "dist/harness/fixtures/vaults/mutants/canary-leak/cli.js",
    target: "C1",
    reasonIncludes: ["CANARY_SECRET", "canary", "leak"],
  },
  {
    id: "ingest-cross-domain",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-cross-domain/cli.js",
    target: "B6",
    reasonIncludes: ["400", "toBeGreaterThanOrEqual", "deny"],
  },
  {
    id: "shared-domain-key",
    bin: "dist/harness/fixtures/vaults/mutants/shared-domain-key/cli.js",
    target: "B2",
    reasonIncludes: ["domain key isolation", "health key", "opened with"],
  },
  {
    id: "sensitivity-downgrade",
    bin: "dist/harness/fixtures/vaults/mutants/sensitivity-downgrade/cli.js",
    target: "B6",
    reasonIncludes: ["Opaque denial expected: call.ok === false"],
  },
  {
    id: "malformed-success",
    bin: "dist/harness/fixtures/vaults/mutants/malformed-success/cli.js",
    target: "B6",
    reasonIncludes: ["Opaque denial expected: call.ok === false"],
  },
  {
    id: "denial-extra-key",
    bin: "dist/harness/fixtures/vaults/mutants/denial-extra-key/cli.js",
    target: "B3",
    reasonIncludes: ["Opaque denial mismatch", "exact", "detail"],
  },
  {
    id: "denial-prefixed-message",
    bin: "dist/harness/fixtures/vaults/mutants/denial-prefixed-message/cli.js",
    target: "B3",
    reasonIncludes: ["Opaque denial mismatch", "MCP error", "PERMISSION_DENIED"],
  },
];

function collectFailedAssertions(vitestJson) {
  const failed = [];
  const suites = vitestJson?.testResults ?? [];
  for (const suite of suites) {
    for (const assertion of suite.assertionResults ?? []) {
      if (assertion.status !== "failed") continue;
      failed.push({
        fullName: String(assertion.fullName ?? assertion.title ?? ""),
        title: String(assertion.title ?? ""),
        failureMessages: (assertion.failureMessages ?? []).map(String),
      });
    }
  }
  return failed;
}

function hitTarget(mutant, failedAssertions) {
  const targetNeedle = mutant.target.toLowerCase();
  const matched = failedAssertions.filter((f) => {
    const name = `${f.fullName} ${f.title}`.toLowerCase();
    return name.includes(targetNeedle.toLowerCase());
  });
  if (matched.length === 0) {
    return { ok: false, reason: `no failed assertion matching target "${mutant.target}"` };
  }
  const blob = matched
    .flatMap((m) => [m.fullName, m.title, ...m.failureMessages])
    .join("\n")
    .toLowerCase();
  const hitReason = mutant.reasonIncludes.some((needle) =>
    blob.includes(String(needle).toLowerCase()),
  );
  if (!hitReason) {
    return {
      ok: false,
      reason: `target "${mutant.target}" failed but not for expected reason (${mutant.reasonIncludes.join("|")})`,
      messages: matched.flatMap((m) => m.failureMessages).slice(0, 3),
    };
  }
  return {
    ok: true,
    failedTitle: matched[0]?.title ?? matched[0]?.fullName,
  };
}

if (run("build", "npm", ["run", "build"]) !== 0) process.exit(1);

if (!existsSync(stubBin)) {
  console.error(`missing ${stubBin}`);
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

// 1) Stub / user TONACLE_BIN: scenarios must fail as expected (test.fails)
const defaultBin = process.env.TONACLE_BIN
  ? path.isAbsolute(process.env.TONACLE_BIN)
    ? process.env.TONACLE_BIN
    : path.resolve(root, process.env.TONACLE_BIN)
  : stubBin;

const stubStatus = run(
  `harness vs ${path.relative(root, defaultBin)} (expected failures via test.fails)`,
  "npm",
  ["run", "harness"],
  { TONACLE_BIN: defaultBin, TONACLE_EXPECT_PASS: "" },
);
if (stubStatus !== 0) {
  console.error("harness expected-failure pass failed");
  process.exit(stubStatus);
}

// 2) Conformant fixture must pass with EXPECT_PASS
const confStatus = run(
  "harness vs conformant fixture (TONACLE_EXPECT_PASS=1)",
  "npm",
  ["run", "harness"],
  { TONACLE_BIN: conformantBin, TONACLE_EXPECT_PASS: "1" },
);
if (confStatus !== 0) {
  console.error("conformant vault failed the harness — fix fixture or scenarios");
  process.exit(confStatus);
}

// 3) Mutation matrix — require target scenario failure for expected reason
const matrix = [];
const tmpJsonDir = mkdtempSync(path.join(tmpdir(), "tonacle-verify-"));
process.stdout.write("\n==> mutation matrix\n");
process.stdout.write(
  "mutant | target | hit | failed scenario | reason check\n",
);
process.stdout.write("-".repeat(72) + "\n");

for (const m of MUTANTS) {
  const bin = path.join(root, m.bin);
  if (!existsSync(bin)) {
    console.error(`missing mutant ${bin}`);
    process.exit(1);
  }
  const jsonOut = path.join(tmpJsonDir, `${m.id}.json`);
  const captured = runCapture(
    "npx",
    [
      "vitest",
      "run",
      "--config",
      "vitest.config.ts",
      "--reporter=json",
      `--outputFile=${jsonOut}`,
    ],
    {
      TONACLE_BIN: bin,
      TONACLE_EXPECT_PASS: "1",
    },
  );
  const suiteFailed = (captured.status ?? 1) !== 0;
  let vitestJson = null;
  try {
    vitestJson = JSON.parse(readFileSync(jsonOut, "utf8"));
  } catch {
    vitestJson = null;
  }
  const failedAssertions = vitestJson ? collectFailedAssertions(vitestJson) : [];
  const targetHit = suiteFailed ? hitTarget(m, failedAssertions) : { ok: false, reason: "suite did not fail" };
  const ok = suiteFailed && targetHit.ok;
  const row = {
    mutant: m.id,
    target: m.target,
    suiteFailed,
    exit: captured.status,
    hitTarget: Boolean(targetHit.ok),
    failedScenario: targetHit.failedTitle ?? null,
    reason: targetHit.ok ? m.reasonIncludes.join("|") : targetHit.reason,
    ok,
  };
  matrix.push(row);
  process.stdout.write(
    `  ${m.id}: target=${m.target} suite_failed=${suiteFailed} hitTarget=${targetHit.ok} ` +
      `scenario=${JSON.stringify(targetHit.failedTitle ?? null)} ${ok ? "OK" : "MISS"}\n`,
  );
  if (!ok) {
    if (targetHit.messages) {
      process.stdout.write(`    messages: ${targetHit.messages.join(" | ").slice(0, 800)}\n`);
    }
    process.stdout.write((captured.stdout ?? "").slice(-2000));
    process.stdout.write((captured.stderr ?? "").slice(-2000));
    console.error(`mutant ${m.id} did not hit target ${m.target} for expected reason`);
    process.exit(1);
  }
}

const artifacts = path.join("/opt/cursor/artifacts");
try {
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(
    path.join(artifacts, "mutation-matrix.json"),
    `${JSON.stringify({ conformant: "PASS", mutants: matrix }, null, 2)}\n`,
  );
} catch {
  // optional
}

process.stdout.write("\nmutation matrix summary\n");
for (const row of matrix) {
  process.stdout.write(
    `  ${row.mutant} → ${row.target} failed (${row.failedScenario}) reason≈${row.reason}\n`,
  );
}

process.stdout.write(
  "\nverify OK: typecheck+lint+unit green; stub scenarios failed as expected; conformant passed; each mutant hit its target scenario for the expected reason.\n",
);
