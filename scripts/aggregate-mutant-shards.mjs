#!/usr/bin/env node
/**
 * Aggregate CI mutant shard JSON artifacts.
 *
 * Fails unless:
 * - every expected shard file is present
 * - the union of executed+detected mutant ids equals the full MUTANTS table
 * - no duplicates across shards
 * - every reported mutant has executed=true and detected=true
 *
 * Usage:
 *   node scripts/aggregate-mutant-shards.mjs --dir DIR --expected-shards 0,1,2,3,4,5,6
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  MUTANT_SHARD_COUNT,
  allMutantIds,
  validateMutationMatrix,
} from "./mutation-matrix.mjs";

function parseArgs(argv) {
  let dir = null;
  let expectedShards = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") {
      dir = argv[++i];
    } else if (a === "--expected-shards") {
      expectedShards = String(argv[++i])
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => Number(s));
    } else {
      console.error(`unknown arg: ${a}`);
      process.exit(2);
    }
  }
  if (!dir) {
    console.error("missing --dir");
    process.exit(2);
  }
  if (!expectedShards || expectedShards.length === 0) {
    expectedShards = [...Array(MUTANT_SHARD_COUNT).keys()];
  }
  return { dir, expectedShards };
}

function main() {
  const { dir, expectedShards } = parseArgs(process.argv.slice(2));
  const validation = validateMutationMatrix();
  if (!validation.ok) {
    for (const err of validation.errors) console.error(err);
    process.exit(1);
  }

  const expectedIds = allMutantIds();
  const expectedSet = new Set(expectedIds);
  const seen = new Map(); // id -> shard
  const errors = [];

  if (!existsSync(dir)) {
    console.error(`artifact dir missing: ${dir}`);
    process.exit(1);
  }

  for (const shard of expectedShards) {
    if (!Number.isInteger(shard) || shard < 0) {
      errors.push(`invalid expected shard index: ${shard}`);
    }
  }

  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  process.stdout.write(
    `aggregate: expected shards [${expectedShards.join(",")}] ` +
      `(${expectedIds.length} mutants); found json files: ${files.join(", ") || "(none)"}\n`,
  );

  for (const shard of expectedShards) {
    const name = `mutants-shard-${shard}.json`;
    const full = path.join(dir, name);
    if (!existsSync(full)) {
      // Also accept nested download-artifact layouts: dir/**/mutants-shard-N.json
      const nested = files.find(
        (f) => path.basename(f) === name || f.endsWith(`/${name}`),
      );
      if (!nested) {
        // search recursively one level
        let found = null;
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const candidate = path.join(dir, ent.name, name);
          if (existsSync(candidate)) {
            found = candidate;
            break;
          }
        }
        if (!found) {
          errors.push(`missing shard artifact: ${name}`);
          continue;
        }
        ingestShardFile(found, shard, seen, expectedSet, errors);
        continue;
      }
    }
    const filePath = existsSync(full)
      ? full
      : path.join(dir, files.find((f) => path.basename(f) === name));
    ingestShardFile(filePath, shard, seen, expectedSet, errors);
  }

  for (const id of expectedIds) {
    if (!seen.has(id)) {
      errors.push(`mutant never executed/detected in any shard: ${id}`);
    }
  }

  for (const [id] of seen) {
    if (!expectedSet.has(id)) {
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
    `aggregate OK: ${expectedIds.length} mutants executed and detected across ${expectedShards.length} shards.\n`,
  );
}

function ingestShardFile(filePath, expectedShard, seen, expectedSet, errors) {
  let payload;
  try {
    payload = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    errors.push(`unreadable shard file ${filePath}: ${err}`);
    return;
  }
  if (payload.shard !== expectedShard) {
    errors.push(
      `${path.basename(filePath)}: shard field ${JSON.stringify(payload.shard)} !== expected ${expectedShard}`,
    );
  }
  if (!Array.isArray(payload.mutants)) {
    errors.push(`${path.basename(filePath)}: missing mutants array`);
    return;
  }
  if (payload.mutants.length === 0) {
    errors.push(`${path.basename(filePath)}: empty mutants array`);
  }

  for (const row of payload.mutants) {
    const id = row?.id;
    if (typeof id !== "string" || !id) {
      errors.push(`${path.basename(filePath)}: mutant row missing id`);
      continue;
    }
    if (seen.has(id)) {
      errors.push(
        `mutant ${id} reported by shard ${seen.get(id)} and shard ${expectedShard}`,
      );
      continue;
    }
    if (!expectedSet.has(id)) {
      errors.push(`shard ${expectedShard} reported unknown mutant ${id}`);
      continue;
    }
    if (row.executed !== true) {
      errors.push(`mutant ${id}: executed !== true`);
      continue;
    }
    if (row.detected !== true) {
      errors.push(`mutant ${id}: detected !== true`);
      continue;
    }
    if (row.ok !== true) {
      errors.push(`mutant ${id}: ok !== true`);
      continue;
    }
    seen.set(id, expectedShard);
  }

  const executedCount = payload.mutants.filter((m) => m.executed === true).length;
  const detectedCount = payload.mutants.filter((m) => m.detected === true).length;
  if (executedCount !== payload.mutants.length || detectedCount !== payload.mutants.length) {
    errors.push(
      `shard ${expectedShard}: executed/detected counts do not cover all listed mutants ` +
        `(executed=${executedCount} detected=${detectedCount} listed=${payload.mutants.length})`,
    );
  }
}

main();
