#!/usr/bin/env node
/**
 * Run mutation matrix entries (optionally one CI shard).
 * Each mutant executes only its declared detecting scenarios.
 *
 * Usage:
 *   node scripts/run-mutants.mjs
 *   node scripts/run-mutants.mjs --shard 0 --out-dir ./mutant-results
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MUTANT_SHARD_COUNT,
  MUTANTS,
  REPO_ROOT,
  mutantsForShard,
  scenarioFiles,
  scenarioTestNamePattern,
  validateMutationMatrix,
} from "./mutation-matrix.mjs";

function parseArgs(argv) {
  let shard = null;
  let shardCount = MUTANT_SHARD_COUNT;
  let outDir = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--shard") {
      shard = Number(argv[++i]);
    } else if (a === "--shard-count") {
      shardCount = Number(argv[++i]);
    } else if (a === "--out-dir") {
      outDir = argv[++i];
    } else if (a === "--help" || a === "-h") {
      process.stdout.write(
        "Usage: node scripts/run-mutants.mjs [--shard N] [--shard-count N] [--out-dir DIR]\n",
      );
      process.exit(0);
    } else {
      console.error(`unknown arg: ${a}`);
      process.exit(2);
    }
  }
  return { shard, shardCount, outDir };
}

function collectAssertions(vitestJson) {
  const all = [];
  for (const suite of vitestJson?.testResults ?? []) {
    for (const assertion of suite.assertionResults ?? []) {
      all.push({
        status: String(assertion.status ?? ""),
        fullName: String(assertion.fullName ?? assertion.title ?? ""),
        title: String(assertion.title ?? ""),
        failureMessages: (assertion.failureMessages ?? []).map(String),
      });
    }
  }
  return all;
}

function matchesScenario(assertion, scenarioId) {
  const name = `${assertion.fullName} ${assertion.title}`;
  const lower = name.toLowerCase();
  const id = scenarioId.toLowerCase();
  // Token boundary: id followed by space or colon, or end — avoids F1 matching F10.
  const re = new RegExp(
    `(^|[\\s—-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=[\\s:]|$)`,
    "i",
  );
  return re.test(name) || lower.includes(`${id}:`) || lower.includes(`${id} `);
}

/**
 * @param {import('./mutation-matrix.mjs').Mutant | object} mutant
 * @param {object[]} assertions
 */
function evaluateMutant(mutant, assertions, suiteFailed) {
  const ran = assertions.filter((a) => a.status !== "skipped");
  if (ran.length === 0) {
    return {
      ok: false,
      reason: "no scenarios executed (testNamePattern matched nothing)",
      failedScenario: null,
      messages: [],
    };
  }
  if (!suiteFailed) {
    return {
      ok: false,
      reason: "suite did not fail",
      failedScenario: null,
      messages: [],
    };
  }

  const failedTitles = [];
  for (const sid of mutant.scenarios) {
    const matched = assertions.filter((a) => matchesScenario(a, sid));
    const executed = matched.filter((a) => a.status !== "skipped");
    if (executed.length === 0) {
      return {
        ok: false,
        reason: `scenario "${sid}" was not executed`,
        failedScenario: null,
        messages: [],
      };
    }
    const failed = executed.filter((a) => a.status === "failed");
    if (failed.length === 0) {
      return {
        ok: false,
        reason: `scenario "${sid}" did not fail`,
        failedScenario: executed[0]?.title ?? null,
        messages: [],
      };
    }
    failedTitles.push(failed[0]?.title ?? failed[0]?.fullName ?? sid);
  }

  const failedForTargets = assertions.filter(
    (a) =>
      a.status === "failed" &&
      mutant.scenarios.some((sid) => matchesScenario(a, sid)),
  );
  const blob = failedForTargets.flatMap((m) => m.failureMessages).join("\n");
  if (!blob.includes(mutant.reason)) {
    return {
      ok: false,
      reason: `scenarios failed but not for expected reason (${mutant.reason})`,
      failedScenario: failedTitles[0] ?? null,
      messages: failedForTargets.flatMap((m) => m.failureMessages).slice(0, 3),
    };
  }
  return {
    ok: true,
    reason: mutant.reason,
    failedScenario: failedTitles[0] ?? null,
    messages: [],
  };
}

function runOneMutant(mutant, tmpJsonDir) {
  const bin = path.join(REPO_ROOT, mutant.bin);
  if (!existsSync(bin)) {
    return {
      mutant: mutant.id,
      scenarios: [...mutant.scenarios],
      executed: false,
      detected: false,
      suiteFailed: false,
      exit: null,
      failedScenario: null,
      reason: `missing mutant binary ${bin}`,
      ok: false,
    };
  }

  const jsonOut = path.join(tmpJsonDir, `${mutant.id}.json`);
  const pattern = scenarioTestNamePattern(mutant.scenarios);
  const files = scenarioFiles(mutant.scenarios);
  const captured = spawnSync(
    "npx",
    [
      "vitest",
      "run",
      "--config",
      "vitest.config.ts",
      "--reporter=json",
      `--outputFile=${jsonOut}`,
      "-t",
      pattern,
      ...files,
    ],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, TONACLE_BIN: bin },
      shell: false,
    },
  );

  const suiteFailed = (captured.status ?? 1) !== 0;
  let vitestJson = null;
  try {
    vitestJson = JSON.parse(readFileSync(jsonOut, "utf8"));
  } catch {
    vitestJson = null;
  }
  const assertions = vitestJson ? collectAssertions(vitestJson) : [];
  const verdict = evaluateMutant(mutant, assertions, suiteFailed);
  return {
    mutant: mutant.id,
    scenarios: [...mutant.scenarios],
    executed: assertions.some((a) => a.status !== "skipped"),
    detected: Boolean(verdict.ok),
    suiteFailed,
    exit: captured.status,
    failedScenario: verdict.failedScenario,
    reason: verdict.ok ? mutant.reason : verdict.reason,
    ok: Boolean(verdict.ok),
    messages: verdict.messages,
    stdoutTail: verdict.ok ? undefined : (captured.stdout ?? "").slice(-2000),
    stderrTail: verdict.ok ? undefined : (captured.stderr ?? "").slice(-2000),
  };
}

export function runMutants(list, { failFast = true } = {}) {
  const validation = validateMutationMatrix(REPO_ROOT);
  if (!validation.ok) {
    for (const err of validation.errors) {
      console.error(`mutation-matrix: ${err}`);
    }
    process.exit(1);
  }

  const tmpJsonDir = mkdtempSync(path.join(tmpdir(), "tonacle-mutants-"));
  const results = [];
  process.stdout.write(
    "mutant | scenarios | hit | failed scenario | reason check\n",
  );
  process.stdout.write("-".repeat(72) + "\n");

  for (const m of list) {
    const row = runOneMutant(m, tmpJsonDir);
    results.push(row);
    process.stdout.write(
      `  ${row.mutant}: scenarios=${JSON.stringify(row.scenarios)} ` +
        `executed=${row.executed} detected=${row.detected} ` +
        `scenario=${JSON.stringify(row.failedScenario)} ${row.ok ? "OK" : "MISS"}\n`,
    );
    if (!row.ok) {
      if (row.messages?.length) {
        process.stdout.write(
          `    messages: ${row.messages.join(" | ").slice(0, 800)}\n`,
        );
      }
      if (row.stdoutTail) process.stdout.write(row.stdoutTail);
      if (row.stderrTail) process.stdout.write(row.stderrTail);
      console.error(
        `mutant ${row.mutant} did not hit scenarios ${row.scenarios.join(",")} for expected reason`,
      );
      if (failFast) process.exit(1);
    }
  }
  return results;
}

function main() {
  const { shard, shardCount, outDir } = parseArgs(process.argv.slice(2));
  const list =
    shard === null
      ? [...MUTANTS]
      : mutantsForShard(shard, shardCount);

  process.stdout.write(
    shard === null
      ? `\n==> mutation matrix (${list.length} mutants, targeted scenarios)\n`
      : `\n==> mutation shard ${shard}/${shardCount} (${list.length} mutants)\n`,
  );

  if (shard !== null && list.length === 0) {
    console.error(`shard ${shard} has zero mutants — refuse empty shard`);
    process.exit(1);
  }

  if (shard !== null && shardCount !== MUTANT_SHARD_COUNT) {
    console.error(
      `--shard-count ${shardCount} !== MUTANT_SHARD_COUNT ${MUTANT_SHARD_COUNT}`,
    );
    process.exit(1);
  }

  const results = runMutants(list, { failFast: true });
  const payload = {
    sha: resolveArtifactSha(),
    shard: shard === null ? null : shard,
    shardCount: shard === null ? MUTANT_SHARD_COUNT : shardCount,
    mutantCount: results.length,
    mutants: results.map((r) => ({
      id: r.mutant,
      scenarios: r.scenarios,
      status: r.ok ? "detected" : "missed",
      failedScenario: r.failedScenario,
      reason: r.reason,
    })),
  };

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    const outFile =
      shard === null
        ? path.join(outDir, "mutants-all.json")
        : path.join(outDir, `mutants-shard-${shard}.json`);
    writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`);
    process.stdout.write(`wrote ${outFile}\n`);
  }

  const missed = results.filter((r) => !r.ok);
  if (missed.length > 0) {
    process.exit(1);
  }
  process.stdout.write(
    `\nmutation OK: ${results.length} mutants executed and detected via targeted scenarios.\n`,
  );
}

function resolveArtifactSha() {
  const fromEnv = process.env.GITHUB_SHA;
  if (typeof fromEnv === "string" && /^[0-9a-f]{40}$/.test(fromEnv)) {
    return fromEnv;
  }
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
    if (/^[0-9a-f]{40}$/.test(head)) return head;
  } catch {
    // fall through
  }
  console.error("cannot resolve artifact sha from GITHUB_SHA or git HEAD");
  process.exit(1);
}

const isDirect =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isDirect) {
  main();
}
