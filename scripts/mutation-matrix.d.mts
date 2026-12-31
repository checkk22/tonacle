/** Ambient types for scripts/mutation-matrix.mjs (typed declarative table). */

export type ScenarioId =
  | "A e2e"
  | "B1"
  | "B2"
  | "B3"
  | "B4"
  | "B5"
  | "B6"
  | "B7"
  | "B9"
  | "B10"
  | "B11"
  | "B12"
  | "B13"
  | "B14"
  | "B15"
  | "B16"
  | "B17"
  | "C1"
  | "D1"
  | "D2"
  | "D3"
  | "D4"
  | "D5"
  | "E1"
  | "E2"
  | "E3"
  | "E4"
  | "E5"
  | "F1"
  | "F2"
  | "F3"
  | "F4"
  | "F5"
  | "F6"
  | "F7"
  | "F8"
  | "F9"
  | "F10"
  | "F11"
  | "F12"
  | "F13"
  | "F14"
  | "F15"
  | "F16"
  | "F17"
  | "F18"
  | "F19"
  | "G1"
  | "G2"
  | "G3"
  | "G4"
  | "G5"
  | "G6"
  | "G7"
  | "G8"
  | "G9"
  | "G10"
  | "H1"
  | "I1";

export type Mutant = {
  readonly id: string;
  readonly bin: string;
  readonly scenarios: readonly [ScenarioId, ...ScenarioId[]];
  readonly reason: string;
};

/** Source-level env-escape mutant killed by test/unit/no-env-escape.test.ts. */
export type EnvAccessMutant = {
  readonly id: string;
  readonly fixture: string;
  readonly reason: string;
  readonly needle: string;
};

export declare const SCENARIO_IDS: readonly ScenarioId[];
export declare const MUTANTS: readonly Mutant[];
export declare const ENV_ACCESS_MUTANTS: readonly EnvAccessMutant[];
export declare const MUTANT_SHARD_COUNT: number;
export declare const REPO_ROOT: string;

export declare function validateEnvAccessMutants(
  repoRoot?: string,
): { ok: true } | { ok: false; errors: string[] };

export declare function scenarioTestNamePattern(
  scenarios: readonly ScenarioId[],
): string;
export declare function scenarioFiles(
  scenarios: readonly ScenarioId[],
): string[];
export declare function discoverScenarioTitles(repoRoot?: string): string[];
export declare function titleToScenarioId(title: string): ScenarioId | null;
export declare function validateMutationMatrix(
  repoRoot?: string,
): { ok: true } | { ok: false; errors: string[] };
export declare function workflowShardMatrixErrors(repoRoot: string): string[];
export declare function parseWorkflowMutantShards(yaml: string): number[];
export declare function mutantsForShard(
  shard: number,
  shardCount?: number,
): Mutant[];
export declare function allMutantIds(): string[];
