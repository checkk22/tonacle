import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MUTANTS,
  MUTANT_SHARD_COUNT,
  discoverScenarioTitles,
  mutantsForShard,
  titleToScenarioId,
} from "../../scripts/mutation-matrix.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const aggregator = path.join(root, "scripts/aggregate-mutant-shards.mjs");
const flattener = path.join(root, "scripts/flatten-mutant-artifacts.mjs");
const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

type MutantRow = {
  id: string;
  scenarios: string[];
  status: string;
  failedScenario: string | null;
  reason: string;
  executed?: boolean;
  detected?: boolean;
  ok?: boolean;
};

type ShardPayload = {
  sha: string;
  shard: number;
  shardCount: number;
  mutantCount: number;
  mutants: MutantRow[];
  extra?: string;
};

const dirs: string[] = [];
const titlesByScenario = new Map<string, string>();
for (const title of discoverScenarioTitles(root)) {
  const id = titleToScenarioId(title);
  if (id && !titlesByScenario.has(id)) titlesByScenario.set(id, title);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function mutantById(id: string) {
  const found = MUTANTS.find((m) => m.id === id);
  if (!found) throw new Error(`unknown mutant ${id}`);
  return found;
}

function scenarioTitle(scenarioId: string): string {
  const title = titlesByScenario.get(scenarioId);
  if (!title) throw new Error(`no scenario title for ${scenarioId}`);
  return title;
}

function detectedRow(id: string, extras: Partial<MutantRow> = {}): MutantRow {
  const m = mutantById(id);
  const first = m.scenarios[0];
  if (!first) throw new Error(`mutant ${id} has no scenarios`);
  return {
    id: m.id,
    scenarios: [...m.scenarios],
    status: "detected",
    failedScenario: scenarioTitle(first),
    reason: m.reason,
    ...extras,
  };
}

function shardPayload(shard: number, extras: Partial<ShardPayload> = {}): ShardPayload {
  const assigned = mutantsForShard(shard, MUTANT_SHARD_COUNT);
  const mutants = assigned.map((m) => detectedRow(m.id));
  return {
    sha: SHA,
    shard,
    shardCount: MUTANT_SHARD_COUNT,
    mutantCount: mutants.length,
    mutants,
    ...extras,
  };
}

function writeValidTree(dir: string): void {
  for (let shard = 0; shard < MUTANT_SHARD_COUNT; shard++) {
    writeFileSync(
      path.join(dir, `mutants-shard-${shard}.json`),
      `${JSON.stringify(shardPayload(shard), null, 2)}\n`,
    );
  }
}

function freshDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "tonacle-aggregate-"));
  dirs.push(dir);
  return dir;
}

function runAggregate(dir: string) {
  return spawnSync(process.execPath, [aggregator, "--dir", dir], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GITHUB_SHA: SHA },
  });
}

function combined(result: { stdout: string; stderr: string }): string {
  return `${result.stdout}${result.stderr}`;
}

describe("aggregate mutant shards (fail-closed)", () => {
  it("accepts exactly the N expected shard files with closed detected rows", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const result = runAggregate(dir);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`aggregate OK: ${MUTANTS.length} mutants`);
  });

  // Case 1 — extra files / dirs. Pre-hardening aggregator ignored extras and exited 0.
  it("fails when an unexpected file is present (evil.json)", () => {
    const dir = freshDir();
    writeValidTree(dir);
    writeFileSync(path.join(dir, "evil.json"), "{}\n");
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/unexpected file: evil\.json/);
  });

  it("fails when an unexpected shard file is present (mutants-shard-7.json)", () => {
    const dir = freshDir();
    writeValidTree(dir);
    writeFileSync(path.join(dir, "mutants-shard-7.json"), "{}\n");
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/unexpected file: mutants-shard-7\.json/);
  });

  it("fails when a subdirectory is present", () => {
    const dir = freshDir();
    writeValidTree(dir);
    mkdirSync(path.join(dir, "nested"));
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/unexpected subdirectory: nested/);
  });

  // Case 2 — closed JSON + table + sha. Pre-hardening aggregator ignored these.
  it("fails when a shard JSON has an unknown key", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const payload = shardPayload(0, { extra: "nope" });
    writeFileSync(
      path.join(dir, "mutants-shard-0.json"),
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/unknown key "extra"/);
  });

  it("fails when a mutant row has an unknown key", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const payload = shardPayload(0);
    const row = payload.mutants[0];
    if (!row) throw new Error("empty shard 0");
    payload.mutants[0] = { ...row, executed: true };
    writeFileSync(
      path.join(dir, "mutants-shard-0.json"),
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/unknown key "executed"/);
  });

  it("fails when reason does not match the declarative table", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const payload = shardPayload(0);
    const row = payload.mutants[0];
    if (!row) throw new Error("empty shard 0");
    payload.mutants[0] = { ...row, reason: "not the table reason" };
    writeFileSync(
      path.join(dir, "mutants-shard-0.json"),
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/reason does not match the declarative table/);
  });

  it("fails when scenarios do not match the declarative table", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const payload = shardPayload(0);
    const row = payload.mutants[0];
    if (!row) throw new Error("empty shard 0");
    payload.mutants[0] = { ...row, scenarios: ["B7"] };
    writeFileSync(
      path.join(dir, "mutants-shard-0.json"),
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/scenarios \["B7"\] !== table/);
  });

  it("fails when mutants are swapped across shards the table assigned", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const shard0 = mutantsForShard(0, MUTANT_SHARD_COUNT);
    const shard1 = mutantsForShard(1, MUTANT_SHARD_COUNT);
    const a = shard0[0];
    const b = shard1[0];
    if (!a || !b) throw new Error("need mutants in shards 0 and 1");
    const payload0 = shardPayload(0);
    const payload1 = shardPayload(1);
    payload0.mutants = [detectedRow(b.id), ...shard0.slice(1).map((m) => detectedRow(m.id))];
    payload1.mutants = [detectedRow(a.id), ...shard1.slice(1).map((m) => detectedRow(m.id))];
    writeFileSync(
      path.join(dir, "mutants-shard-0.json"),
      `${JSON.stringify(payload0, null, 2)}\n`,
    );
    writeFileSync(
      path.join(dir, "mutants-shard-1.json"),
      `${JSON.stringify(payload1, null, 2)}\n`,
    );
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/assigned to shard/);
  });

  it("fails when --sha differs from a defined GITHUB_SHA", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const other = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const result = spawnSync(
      process.execPath,
      [aggregator, "--dir", dir, "--sha", SHA],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, GITHUB_SHA: other },
      },
    );
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/--sha .*GITHUB_SHA|GITHUB_SHA .*--sha/);
  });

  it("fails when a shard JSON repeats a key", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const payload = shardPayload(0);
    const encoded = JSON.stringify(payload);
    // Last-wins JSON.parse would keep the matching sha; duplicate keys must fail.
    const duplicated = encoded.replace(
      `"sha":"${SHA}"`,
      `"sha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","sha":"${SHA}"`,
    );
    if (duplicated === encoded) throw new Error("failed to inject duplicate sha key");
    writeFileSync(path.join(dir, "mutants-shard-0.json"), `${duplicated}\n`);
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/duplicate key "sha"/);
  });

  it("fails when GITHUB_ACTIONS=true and GITHUB_SHA is missing", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_ACTIONS: "true" };
    delete env["GITHUB_SHA"];
    const result = spawnSync(
      process.execPath,
      [aggregator, "--dir", dir, "--sha", SHA],
      {
        cwd: root,
        encoding: "utf8",
        env,
      },
    );
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/GITHUB_SHA.*GITHUB_ACTIONS|GITHUB_ACTIONS.*GITHUB_SHA/);
  });

  it("fails when a mutant row repeats a key", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const payload = shardPayload(0);
    const encoded = JSON.stringify(payload);
    const first = payload.mutants[0];
    if (!first) throw new Error("shard 0 has no mutant rows");
    const needle = `"id":"${first.id}"`;
    const duplicated = encoded.replace(
      needle,
      `"id":"row-duplicate-bait","id":"${first.id}"`,
    );
    if (duplicated === encoded) throw new Error("failed to inject duplicate row id key");
    writeFileSync(path.join(dir, "mutants-shard-0.json"), `${duplicated}\n`);
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/duplicate key "id"/);
  });

  it("fails when a nested object repeats a key", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const payload = shardPayload(0);
    const encoded = JSON.stringify(payload);
    const first = payload.mutants[0];
    if (!first) throw new Error("shard 0 has no mutant rows");
    const needle = `"status":"${first.status}"`;
    const duplicated = encoded.replace(
      needle,
      `"status":"nested-duplicate-bait","status":"${first.status}"`,
    );
    if (duplicated === encoded) throw new Error("failed to inject duplicate nested status key");
    writeFileSync(path.join(dir, "mutants-shard-0.json"), `${duplicated}\n`);
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/duplicate key "status"/);
  });

  it("fails when artifact sha does not match GITHUB_SHA", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const payload = shardPayload(0);
    payload.sha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    writeFileSync(
      path.join(dir, "mutants-shard-0.json"),
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(
      /sha "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" !== expected/,
    );
  });

  // Case 3 — status is the single source of truth. Pre-hardening aggregator
  // only looked at executed/detected/ok, so status "missed" with true booleans passed.
  it("fails when status is not detected even if leftover booleans are true", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const payload = shardPayload(0);
    const row = payload.mutants[0];
    if (!row) throw new Error("empty shard 0");
    payload.mutants[0] = {
      ...row,
      status: "missed",
      executed: true,
      detected: true,
      ok: true,
    };
    writeFileSync(
      path.join(dir, "mutants-shard-0.json"),
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/status "missed"/);
  });

  it("fails when status is not detected on an otherwise closed row", () => {
    const dir = freshDir();
    writeValidTree(dir);
    const payload = shardPayload(0);
    const row = payload.mutants[0];
    if (!row) throw new Error("empty shard 0");
    payload.mutants[0] = { ...row, status: "missed" };
    writeFileSync(
      path.join(dir, "mutants-shard-0.json"),
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    const result = runAggregate(dir);
    expect(result.status).not.toBe(0);
    expect(combined(result)).toMatch(/status "missed"/);
  });
});

describe("flatten mutant artifacts", () => {
  it("copies the official download-artifact layout into a flat dir", () => {
    const from = freshDir();
    const to = freshDir();
    for (let shard = 0; shard < MUTANT_SHARD_COUNT; shard++) {
      const dir = path.join(from, `mutants-shard-${shard}`);
      mkdirSync(dir);
      writeFileSync(path.join(dir, `mutants-shard-${shard}.json`), "{}\n");
    }
    const result = spawnSync(
      process.execPath,
      [flattener, "--from", from, "--to", to],
      { cwd: root, encoding: "utf8" },
    );
    expect(result.status).toBe(0);
  });

  it("fails when the download layout has an extra artifact directory", () => {
    const from = freshDir();
    const to = freshDir();
    for (let shard = 0; shard < MUTANT_SHARD_COUNT; shard++) {
      const dir = path.join(from, `mutants-shard-${shard}`);
      mkdirSync(dir);
      writeFileSync(path.join(dir, `mutants-shard-${shard}.json`), "{}\n");
    }
    mkdirSync(path.join(from, "mutants-shard-7"));
    writeFileSync(path.join(from, "mutants-shard-7", "mutants-shard-7.json"), "{}\n");
    const result = spawnSync(
      process.execPath,
      [flattener, "--from", from, "--to", to],
      { cwd: root, encoding: "utf8" },
    );
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/mutants-shard-7/);
  });

  it("fails when the download layout has an unexpected artifact name", () => {
    const from = freshDir();
    const to = freshDir();
    for (let shard = 0; shard < MUTANT_SHARD_COUNT; shard++) {
      const dir = path.join(from, `mutants-shard-${shard}`);
      mkdirSync(dir);
      writeFileSync(path.join(dir, `mutants-shard-${shard}.json`), "{}\n");
    }
    mkdirSync(path.join(from, "evil-artifact"));
    writeFileSync(path.join(from, "evil-artifact", "payload.json"), "{}\n");
    const result = spawnSync(
      process.execPath,
      [flattener, "--from", from, "--to", to],
      { cwd: root, encoding: "utf8" },
    );
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/evil-artifact/);
  });
});

describe("verify workflow artifact download", () => {
  it("downloads every artifact (no pattern filter) so flatten can reject unexpected names", () => {
    const yml = readFileSync(path.join(root, ".github/workflows/verify.yml"), "utf8");
    const downloadBlock = yml.split("Download shard artifacts")[1];
    if (!downloadBlock) throw new Error("missing Download shard artifacts step");
    const step = downloadBlock.split("- name:")[0] ?? downloadBlock;
    expect(step).toMatch(/download-artifact@/);
    expect(step).not.toMatch(/pattern:/);
  });
});
