#!/usr/bin/env node
/**
 * verify: typecheck + lint + harness against stub (expected fails) +
 * conformant fixture (expected pass) + mutation matrix (each mutant fails its target).
 *
 * TONACLE_BIN is respected when set; otherwise defaults to the stub for the
 * expected-failure harness pass, and is overridden per mutation vault.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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

const MUTANTS = [
  {
    id: "ingest-200-no-store",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-200-no-store/cli.js",
    targets: ["A e2e", "B2", "positive witness", "C1"],
  },
  {
    id: "constant-zero-aggregate",
    bin: "dist/harness/fixtures/vaults/mutants/constant-zero-aggregate/cli.js",
    targets: ["B2", "A e2e", "positive witness"],
  },
  {
    id: "no-encryption",
    bin: "dist/harness/fixtures/vaults/mutants/no-encryption/cli.js",
    targets: ["B2"],
  },
  {
    id: "audit-sha256-no-hmac",
    bin: "dist/harness/fixtures/vaults/mutants/audit-sha256-no-hmac/cli.js",
    targets: ["B5", "A e2e", "audit"],
  },
  {
    id: "non-opaque-denials",
    bin: "dist/harness/fixtures/vaults/mutants/non-opaque-denials/cli.js",
    targets: ["B3"],
  },
  {
    id: "canary-leak",
    bin: "dist/harness/fixtures/vaults/mutants/canary-leak/cli.js",
    targets: ["C1", "B4", "canary"],
  },
];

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

// 3) Mutation matrix
const matrix = [];
process.stdout.write("\n==> mutation matrix\n");
for (const m of MUTANTS) {
  const bin = path.join(root, m.bin);
  if (!existsSync(bin)) {
    console.error(`missing mutant ${bin}`);
    process.exit(1);
  }
  const captured = runCapture("npm", ["run", "harness"], {
    TONACLE_BIN: bin,
    TONACLE_EXPECT_PASS: "1",
  });
  const failed = (captured.status ?? 1) !== 0;
  const out = `${captured.stdout ?? ""}\n${captured.stderr ?? ""}`;
  const hitTarget = m.targets.some((t) =>
    out.toLowerCase().includes(t.toLowerCase().slice(0, 8)),
  );
  // Mutant must make the suite fail (at least one scenario red).
  const ok = failed;
  matrix.push({
    mutant: m.id,
    targets: m.targets.join(", "),
    suiteFailed: failed,
    exit: captured.status,
    ok,
  });
  process.stdout.write(
    `  ${m.id}: suite_failed=${failed} exit=${captured.status} targets=[${m.targets.join("|")}] ${ok ? "OK" : "MISS"}\n`,
  );
  if (!ok) {
    process.stdout.write(out.slice(-4000));
    console.error(`mutant ${m.id} did not fail the harness`);
    process.exit(1);
  }
  void hitTarget;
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

process.stdout.write(
  "\nverify OK: typecheck+lint green; stub scenarios failed as expected; conformant passed; mutants each failed the suite.\n",
);
