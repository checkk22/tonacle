import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MUTANTS,
  MUTANT_SHARD_COUNT,
  SCENARIO_IDS,
  discoverScenarioTitles,
  mutantsForShard,
  scenarioFiles,
  scenarioTestNamePattern,
  titleToScenarioId,
  validateMutationMatrix,
  type Mutant,
  type ScenarioId,
} from "../../scripts/mutation-matrix.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("mutation matrix (typed declarative table)", () => {
  it("SCENARIO_IDS matches the ScenarioId union exactly", () => {
    const typed: readonly ScenarioId[] = [
      "A e2e",
      "B1",
      "B2",
      "B3",
      "B4",
      "B5",
      "B6",
      "B7",
      "B9",
      "B10",
      "B11",
      "B12",
      "B13",
      "B14",
      "B15",
      "B16",
      "B17",
      "C1",
      "D1",
      "D2",
      "D3",
      "D4",
      "D5",
      "E1",
      "E2",
      "E3",
      "E4",
      "E5",
      "F1",
      "F2",
      "F3",
      "F4",
      "F5",
      "F6",
      "F7",
      "F8",
      "F9",
      "F10",
      "F11",
      "F12",
      "F13",
      "F14",
      "F15",
      "F16",
      "F17",
      "F18",
      "F19",
      "G1",
      "G2",
      "G3",
      "G4",
      "G5",
      "G6",
      "G7",
      "G8",
      "G9",
      "G10",
      "H1",
      "I1",
    ];
    expect([...SCENARIO_IDS]).toEqual([...typed]);
  });

  it("MUTANTS satisfies the Mutant type (non-empty scenarios)", () => {
    const typed: readonly Mutant[] = MUTANTS;
    expect(typed.length).toBeGreaterThan(0);
    for (const m of typed) {
      expect(m.scenarios.length).toBeGreaterThan(0);
      expect(m.reason.length).toBeGreaterThan(0);
      expect(m.bin).toContain(m.id);
    }
  });

  it("validateMutationMatrix fails closed on empty scenarios or unknown ids", () => {
    const ok = validateMutationMatrix();
    expect(ok).toEqual({ ok: true });

    const titles = discoverScenarioTitles();
    expect(titles.length).toBe(SCENARIO_IDS.length);
    for (const title of titles) {
      expect(titleToScenarioId(title)).not.toBeNull();
    }
  });

  it("every mutant maps to existing scenario files and a usable -t pattern", () => {
    for (const m of MUTANTS as readonly Mutant[]) {
      const files = scenarioFiles(m.scenarios);
      expect(files.length).toBeGreaterThan(0);
      const pattern = scenarioTestNamePattern(m.scenarios);
      expect(pattern.length).toBeGreaterThan(0);
      // F10 must not be swallowed by an unanchored F1.
      if (m.scenarios.includes("F10")) {
        expect(pattern).toContain("F10");
      }
    }
  });

  it("validateMutationMatrix fails when the workflow shard matrix drifts from MUTANT_SHARD_COUNT", () => {
    const repoRoot = seedMatrixRepo([
      "jobs:",
      "  mutants:",
      "    strategy:",
      "      matrix:",
      "        shard: [0, 1, 2, 3, 4, 5]",
      "",
    ]);
    const result = validateMutationMatrix(repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected matrix validation to fail");
    const text = result.errors.join("\n");
    expect(text).toMatch(/MUTANT_SHARD_COUNT|workflow.*shard/i);
    expect(text).not.toMatch(/missing harness scenarios|ENOENT/);
  });

  it("validateMutationMatrix refuses matrix.include", () => {
    const repoRoot = seedMatrixRepo([
      "jobs:",
      "  mutants:",
      "    strategy:",
      "      matrix:",
      "        shard: [0, 1, 2, 3, 4, 5, 6]",
      "        include:",
      "          - shard: 7",
      "",
    ]);
    const result = validateMutationMatrix(repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected matrix.include to be refused");
    expect(result.errors.join("\n")).toMatch(/include/);
  });

  it("validateMutationMatrix refuses matrix.exclude", () => {
    const repoRoot = seedMatrixRepo([
      "jobs:",
      "  mutants:",
      "    strategy:",
      "      matrix:",
      "        shard: [0, 1, 2, 3, 4, 5, 6]",
      "        exclude:",
      "          - shard: 6",
      "",
    ]);
    const result = validateMutationMatrix(repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected matrix.exclude to be refused");
    expect(result.errors.join("\n")).toMatch(/exclude/);
  });

  it("validateMutationMatrix refuses a duplicate shard key in the workflow matrix", () => {
    const repoRoot = seedMatrixRepo([
      "jobs:",
      "  mutants:",
      "    strategy:",
      "      matrix:",
      "        shard: [0, 1, 2, 3, 4, 5, 6]",
      "        shard: [0, 1, 2, 3, 4, 5]",
      "",
    ]);
    const result = validateMutationMatrix(repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected duplicate shard key to be refused");
    expect(result.errors.join("\n")).toMatch(/duplicat/i);
  });

  it("validateMutationMatrix refuses an extra key in the workflow matrix", () => {
    const repoRoot = seedMatrixRepo([
      "jobs:",
      "  mutants:",
      "    strategy:",
      "      matrix:",
      "        shard: [0, 1, 2, 3, 4, 5, 6]",
      "        os: [ubuntu-latest]",
      "",
    ]);
    const result = validateMutationMatrix(repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected extra matrix key to be refused");
    expect(result.errors.join("\n")).toMatch(/os|extra|unexpected/i);
  });

  it("shards partition the full mutant list without gaps or duplicates", () => {
    const seen = new Set<string>();
    for (let shard = 0; shard < MUTANT_SHARD_COUNT; shard++) {
      const part = mutantsForShard(shard, MUTANT_SHARD_COUNT);
      expect(part.length).toBeGreaterThan(0);
      for (const m of part) {
        expect(seen.has(m.id)).toBe(false);
        seen.add(m.id);
      }
    }
    expect(seen.size).toBe(MUTANTS.length);
  });
});

function seedMatrixRepo(workflowLines: string[]): string {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "tonacle-matrix-"));
  tmpDirs.push(repoRoot);
  cpSync(path.join(root, "harness"), path.join(repoRoot, "harness"), {
    recursive: true,
  });
  const workflowDir = path.join(repoRoot, ".github/workflows");
  mkdirSync(workflowDir, { recursive: true });
  writeFileSync(path.join(workflowDir, "verify.yml"), workflowLines.join("\n"));
  return repoRoot;
}
