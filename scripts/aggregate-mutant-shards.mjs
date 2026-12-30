#!/usr/bin/env node
/**
 * Aggregate CI mutant shard JSON artifacts. Fail-closed.
 *
 * The directory must contain exactly the N files
 * `mutants-shard-0.json` … `mutants-shard-(N-1).json` where N is
 * MUTANT_SHARD_COUNT. Extra files, unexpected shard names, and
 * subdirectories are errors.
 *
 * Each file is a closed JSON object bound to the expected commit SHA.
 * Success requires every row `status === "detected"` (single source of
 * truth). Scenario lists and reasons must match the declarative table,
 * and each mutant must appear in the shard the table assigns.
 *
 * Usage:
 *   node scripts/aggregate-mutant-shards.mjs --dir DIR [--sha SHA]
 * SHA defaults to GITHUB_SHA.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  MUTANT_SHARD_COUNT,
  MUTANTS,
  allMutantIds,
  mutantsForShard,
  titleToScenarioId,
  validateMutationMatrix,
} from "./mutation-matrix.mjs";
import { parseJsonNoDuplicateKeys } from "./parse-json-strict.mjs";

const SHA_RE = /^[0-9a-f]{40}$/;
const SHARD_KEYS = Object.freeze([
  "sha",
  "shard",
  "shardCount",
  "mutantCount",
  "mutants",
]);
const ROW_KEYS = Object.freeze([
  "id",
  "scenarios",
  "status",
  "failedScenario",
  "reason",
]);

function parseArgs(argv) {
  let dir = null;
  let sha = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") {
      dir = argv[++i];
    } else if (a === "--sha") {
      sha = argv[++i];
    } else {
      console.error(`unknown arg: ${a}`);
      process.exit(2);
    }
  }
  if (!dir) {
    console.error("missing --dir");
    process.exit(2);
  }
  const envSha = process.env.GITHUB_SHA ?? "";
  if (process.env.GITHUB_ACTIONS === "true" && envSha === "") {
    console.error("missing GITHUB_SHA (required when GITHUB_ACTIONS=true)");
    process.exit(2);
  }
  if (sha !== null && envSha !== "" && sha !== envSha) {
    console.error(`--sha ${sha} differs from GITHUB_SHA ${envSha}`);
    process.exit(2);
  }
  const expectedSha = sha ?? envSha;
  if (!SHA_RE.test(expectedSha)) {
    console.error(
      "missing or invalid commit sha (pass --sha or set GITHUB_SHA to 40 lowercase hex chars)",
    );
    process.exit(2);
  }
  return { dir, expectedSha };
}

function expectedShardIndexes() {
  return [...Array(MUTANT_SHARD_COUNT).keys()];
}

function expectedFileName(shard) {
  return `mutants-shard-${shard}.json`;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function closedKeys(value, allowed, label, errors) {
  const keys = Object.keys(value);
  const allowedSet = new Set(allowed);
  for (const key of keys) {
    if (!allowedSet.has(key)) {
      errors.push(`${label}: unknown key ${JSON.stringify(key)}`);
    }
  }
  for (const key of allowed) {
    if (!Object.hasOwn(value, key)) {
      errors.push(`${label}: missing key ${JSON.stringify(key)}`);
    }
  }
}

function sameStringArray(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return expected.every((item, i) => actual[i] === item);
}

function main() {
  const { dir, expectedSha } = parseArgs(process.argv.slice(2));
  const validation = validateMutationMatrix();
  if (!validation.ok) {
    for (const err of validation.errors) console.error(err);
    process.exit(1);
  }

  const expectedShards = expectedShardIndexes();
  const expectedNames = expectedShards.map(expectedFileName);
  const expectedNameSet = new Set(expectedNames);
  const tableById = new Map(MUTANTS.map((m) => [m.id, m]));
  const assignedShard = new Map();
  for (const shard of expectedShards) {
    for (const mutant of mutantsForShard(shard, MUTANT_SHARD_COUNT)) {
      assignedShard.set(mutant.id, shard);
    }
  }

  const errors = [];
  const seen = new Map();

  if (!existsSync(dir)) {
    console.error(`artifact dir missing: ${dir}`);
    process.exit(1);
  }
  const dirStat = lstatSync(dir);
  if (!dirStat.isDirectory()) {
    console.error(`artifact path is not a directory: ${dir}`);
    process.exit(1);
  }

  const entries = readdirSync(dir, { withFileTypes: true });
  const foundFiles = [];
  for (const ent of entries) {
    if (ent.isDirectory()) {
      errors.push(`unexpected subdirectory: ${ent.name}`);
      continue;
    }
    if (!ent.isFile()) {
      errors.push(`unexpected non-file entry: ${ent.name}`);
      continue;
    }
    foundFiles.push(ent.name);
    if (!expectedNameSet.has(ent.name)) {
      errors.push(`unexpected file: ${ent.name}`);
    }
  }

  process.stdout.write(
    `aggregate: expected shards [${expectedShards.join(",")}] ` +
      `(${allMutantIds().length} mutants, sha=${expectedSha}); ` +
      `found files: ${foundFiles.sort().join(", ") || "(none)"}\n`,
  );

  for (const shard of expectedShards) {
    const name = expectedFileName(shard);
    const full = path.join(dir, name);
    if (!existsSync(full)) {
      errors.push(`missing shard artifact: ${name}`);
      continue;
    }
    const st = lstatSync(full);
    if (!st.isFile()) {
      errors.push(`shard artifact is not a regular file: ${name}`);
      continue;
    }
    ingestShardFile({
      filePath: full,
      expectedShard: shard,
      expectedSha,
      tableById,
      assignedShard,
      seen,
      errors,
    });
  }

  const expectedIds = allMutantIds();
  for (const id of expectedIds) {
    if (!seen.has(id)) {
      errors.push(`mutant never reported as detected in any shard: ${id}`);
    }
  }
  for (const [id] of seen) {
    if (!tableById.has(id)) {
      errors.push(`unexpected mutant id in artifacts: ${id}`);
    }
  }
  if (seen.size !== expectedIds.length) {
    errors.push(
      `mutant count mismatch: artifacts cover ${seen.size}, table has ${expectedIds.length}`,
    );
  }

  if (errors.length > 0) {
    console.error("aggregate FAILED:");
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }

  process.stdout.write(
    `aggregate OK: ${expectedIds.length} mutants detected across ${expectedShards.length} shards.\n`,
  );
}

function ingestShardFile({
  filePath,
  expectedShard,
  expectedSha,
  tableById,
  assignedShard,
  seen,
  errors,
}) {
  const label = path.basename(filePath);
  let payload;
  try {
    payload = parseJsonNoDuplicateKeys(readFileSync(filePath, "utf8"));
  } catch (err) {
    errors.push(`unreadable shard file ${filePath}: ${err}`);
    return;
  }
  if (!isPlainObject(payload)) {
    errors.push(`${label}: root must be a JSON object`);
    return;
  }
  closedKeys(payload, SHARD_KEYS, label, errors);

  if (payload.sha !== expectedSha) {
    errors.push(
      `${label}: sha ${JSON.stringify(payload.sha)} !== expected ${expectedSha}`,
    );
  }
  if (payload.shard !== expectedShard) {
    errors.push(
      `${label}: shard field ${JSON.stringify(payload.shard)} !== expected ${expectedShard}`,
    );
  }
  if (payload.shardCount !== MUTANT_SHARD_COUNT) {
    errors.push(
      `${label}: shardCount ${JSON.stringify(payload.shardCount)} !== MUTANT_SHARD_COUNT ${MUTANT_SHARD_COUNT}`,
    );
  }

  const assigned = mutantsForShard(expectedShard, MUTANT_SHARD_COUNT);
  const assignedIds = assigned.map((m) => m.id);
  if (payload.mutantCount !== assigned.length) {
    errors.push(
      `${label}: mutantCount ${JSON.stringify(payload.mutantCount)} !== assigned ${assigned.length}`,
    );
  }
  if (!Array.isArray(payload.mutants)) {
    errors.push(`${label}: mutants must be an array`);
    return;
  }
  if (payload.mutants.length !== assigned.length) {
    errors.push(
      `${label}: mutants length ${payload.mutants.length} !== assigned ${assigned.length}`,
    );
  }

  const idsInFile = [];
  for (let i = 0; i < payload.mutants.length; i++) {
    const row = payload.mutants[i];
    const rowLabel = `${label} mutants[${i}]`;
    if (!isPlainObject(row)) {
      errors.push(`${rowLabel}: row must be an object`);
      continue;
    }
    closedKeys(row, ROW_KEYS, rowLabel, errors);

    const id = row.id;
    if (typeof id !== "string" || !id) {
      errors.push(`${rowLabel}: mutant row missing id`);
      continue;
    }
    idsInFile.push(id);

    if (seen.has(id)) {
      errors.push(
        `mutant ${id} reported by shard ${seen.get(id)} and shard ${expectedShard}`,
      );
    }

    const table = tableById.get(id);
    if (!table) {
      errors.push(`shard ${expectedShard} reported unknown mutant ${id}`);
      continue;
    }
    const owner = assignedShard.get(id);
    if (owner !== expectedShard) {
      errors.push(
        `mutant ${id} is assigned to shard ${owner}, not shard ${expectedShard}`,
      );
    }
    if (!sameStringArray(row.scenarios, table.scenarios)) {
      errors.push(
        `mutant ${id}: scenarios ${JSON.stringify(row.scenarios)} !== table ${JSON.stringify([...table.scenarios])}`,
      );
    }
    if (row.reason !== table.reason) {
      errors.push(
        `mutant ${id}: reason does not match the declarative table`,
      );
    }

    // Single source of truth: any status other than "detected" fails,
    // regardless of leftover boolean fields (those are unknown keys).
    if (row.status !== "detected") {
      errors.push(
        `mutant ${id}: status ${JSON.stringify(row.status)} !== "detected"`,
      );
    } else {
      if (typeof row.failedScenario !== "string" || row.failedScenario.length === 0) {
        errors.push(`mutant ${id}: failedScenario must be a non-empty scenario title`);
      } else {
        const sid = titleToScenarioId(row.failedScenario);
        if (sid === null || !table.scenarios.includes(sid)) {
          errors.push(
            `mutant ${id}: failedScenario ${JSON.stringify(row.failedScenario)} is not a table scenario`,
          );
        }
      }
      seen.set(id, expectedShard);
    }
  }

  const assignedSet = new Set(assignedIds);
  for (const id of idsInFile) {
    if (!assignedSet.has(id)) {
      errors.push(
        `shard ${expectedShard} reported mutant ${id} which the table did not assign to this shard`,
      );
    }
  }
  for (const id of assignedIds) {
    if (!idsInFile.includes(id)) {
      errors.push(`shard ${expectedShard} missing assigned mutant ${id}`);
    }
  }
}

main();
