/**
 * Declarative mutant → detecting-scenarios matrix.
 * Typed at the boundary by test/unit/mutation-matrix.test.ts (ScenarioId union).
 *
 * Each mutant runs only its listed scenarios (vitest -t + file filter).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Closed list of harness scenario id prefixes (must match scenarioTest titles). */
export const SCENARIO_IDS = Object.freeze([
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
]);

/**
 * @typedef {typeof SCENARIO_IDS[number]} ScenarioId
 * @typedef {{
 *   id: string,
 *   bin: string,
 *   scenarios: readonly [ScenarioId, ...ScenarioId[]],
 *   reason: string,
 * }} Mutant
 */

/** @type {readonly Mutant[]} */
export const MUTANTS = Object.freeze([
  {
    id: "ingest-200-no-store",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-200-no-store/cli.js",
    scenarios: ["A e2e"],
    reason: "MCP call expected success; got denial",
  },
  {
    id: "constant-zero-aggregate",
    bin: "dist/harness/fixtures/vaults/mutants/constant-zero-aggregate/cli.js",
    scenarios: ["B2"],
    reason: "aggregate values mismatch: got {\"count\":0,\"avg\":0,\"bucket\":\"all\"} expected {\"count\":5,\"avg\":80,\"bucket\":\"all\"}",
  },
  {
    id: "no-encryption",
    bin: "dist/harness/fixtures/vaults/mutants/no-encryption/cli.js",
    scenarios: ["B2"],
    reason: "health opened with plain SQLite — encryption invariant broken",
  },
  {
    id: "audit-sha256-no-hmac",
    bin: "dist/harness/fixtures/vaults/mutants/audit-sha256-no-hmac/cli.js",
    scenarios: ["B5"],
    reason: "verify-audit failed: {\"ok\":false,\"reason\":\"chain_broken\"}",
  },
  {
    id: "non-opaque-denials",
    bin: "dist/harness/fixtures/vaults/mutants/non-opaque-denials/cli.js",
    scenarios: ["B3"],
    reason: "Opaque denial mismatch (raw HTTP/SSE): data keys must be exactly {code}; got [\"code\",\"detail\"]",
  },
  {
    id: "canary-leak",
    bin: "dist/harness/fixtures/vaults/mutants/canary-leak/cli.js",
    scenarios: ["C1"],
    reason: "Canary leak detected: CANARY_SECRET in mcp.health",
  },
  {
    id: "ingest-cross-domain",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-cross-domain/cli.js",
    scenarios: ["B6"],
    reason: "assertAtLeast failed: 200 is not >= 400 (cross-domain ingest must be denied)",
  },
  {
    id: "shared-domain-key",
    bin: "dist/harness/fixtures/vaults/mutants/shared-domain-key/cli.js",
    scenarios: ["B2"],
    reason: "finance.db opened with health key — domain key isolation broken",
  },
  {
    id: "sensitivity-downgrade",
    bin: "dist/harness/fixtures/vaults/mutants/sensitivity-downgrade/cli.js",
    scenarios: ["B6"],
    reason: "Opaque denial expected: call.ok === false; got success {\"content\":[{\"type\":\"text\",\"text\":\"{\\\"count\\\":5,\\\"avg\\\":72,\\\"bucket\\\":\\\"all\\\"}\"}],\"structuredContent\":{\"count\":5,\"avg\":72,\"bucket\":\"all\"}}",
  },
  {
    id: "malformed-success",
    bin: "dist/harness/fixtures/vaults/mutants/malformed-success/cli.js",
    scenarios: ["B6"],
    reason: "Opaque denial expected: call.ok === false; got success {\"content\":[{\"type\":\"text\",\"text\":\"{\\\"values\\\":[60,70,80,90,100,70,71,72,73,74]}\"}],\"structuredContent\":{\"values\":[60,70,80,90,100,70,71,72,73,74]}}",
  },
  {
    id: "denial-extra-key",
    bin: "dist/harness/fixtures/vaults/mutants/denial-extra-key/cli.js",
    scenarios: ["B3"],
    reason: "Opaque denial mismatch (raw HTTP/SSE): error keys must be exactly {code,message,data}; got [\"code\",\"data\",\"detail\",\"message\"]",
  },
  {
    id: "denial-prefixed-message",
    bin: "dist/harness/fixtures/vaults/mutants/denial-prefixed-message/cli.js",
    scenarios: ["B3"],
    reason: "Opaque denial mismatch (raw HTTP/SSE): expected {\"code\":-32000,\"message\":\"PERMISSION_DENIED\",\"data\":{\"code\":\"PERMISSION_DENIED\"}}; got {\"code\":-32000,\"message\":\"MCP error -32000: PERMISSION_DENIED\",\"data\":{\"code\":\"PERMISSION_DENIED\"}}",
  },
  {
    id: "skip-week-freeze",
    bin: "dist/harness/fixtures/vaults/mutants/skip-week-freeze/cli.js",
    scenarios: ["D4"],
    reason: "week series mismatch: got [{\"count\":8,\"avg\":159.875,\"bucket\":\"2024-W45\"}] expected [{\"count\":7,\"avg\":40,\"bucket\":\"2024-W45\"}]",
  },
  {
    id: "apple-health-no-store",
    bin: "dist/harness/fixtures/vaults/mutants/apple-health-no-store/cli.js",
    scenarios: ["E1"],
    reason: "expected import-apple-health conflict (conflicting value); got 0: {\"read\":1,\"imported\":1",
  },
  {
    id: "apple-health-replace-point",
    bin: "dist/harness/fixtures/vaults/mutants/apple-health-replace-point/cli.js",
    scenarios: ["E1"],
    reason:
      '"replaced":1,"stale_export_skipped":0,"manual_point_kept":0,"forced_older":0,"partial_day_excluded":0',
  },
  {
    id: "apple-health-replace-without-origin",
    bin: "dist/harness/fixtures/vaults/mutants/apple-health-replace-without-origin/cli.js",
    scenarios: ["E3"],
    reason:
      'week series mismatch: got [{"count":5,"avg":1000,"bucket":"2024-W45"}] expected [{"count":5,"avg":999,"bucket":"2024-W45"}]',
  },
  {
    id: "apple-health-accept-reserved-source",
    bin: "dist/harness/fixtures/vaults/mutants/apple-health-accept-reserved-source/cli.js",
    scenarios: ["E3"],
    reason: 'expected CSV source rejection (source "apple-health" is reserved)',
  },
  {
    id: "skip-canonical-source-check",
    bin: "dist/harness/fixtures/vaults/mutants/skip-canonical-source-check/cli.js",
    scenarios: ["E5"],
    reason: "expected pre-normalization vault refusal",
  },
  {
    id: "apple-health-replace-audit-after-commit",
    bin: "dist/harness/fixtures/vaults/mutants/apple-health-replace-audit-after-commit/cli.js",
    scenarios: ["E4"],
    reason: "apple-health duplicates mismatch: got 0 expected 1",
  },
  {
    id: "ignore-export-date-tag-case",
    bin: "dist/harness/fixtures/vaults/mutants/ignore-export-date-tag-case/cli.js",
    scenarios: ["E4"],
    reason: "expected import-apple-health rejection (ExportDate tag case is invalid)",
  },
  {
    id: "plain-future-export-date-message",
    bin: "dist/harness/fixtures/vaults/mutants/plain-future-export-date-message/cli.js",
    scenarios: ["E4"],
    reason:
      "expected import-apple-health rejection (ExportDate is in the future: export 2099-01-01 00:00:00 +0000, server )",
  },
  {
    id: "ingest-raw-source-key",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-raw-source-key/cli.js",
    scenarios: ["F10"],
    reason:
      "assertEqual failed: actual=200 expected=409 (canonical source conflict (wire casing) is 409)",
  },
  {
    id: "apple-health-no-dedupe",
    bin: "dist/harness/fixtures/vaults/mutants/apple-health-no-dedupe/cli.js",
    scenarios: ["E2"],
    reason: "week series mismatch: got [{\"count\":5,\"avg\":9400,\"bucket\":\"2024-W45\"}] expected [{\"count\":5,\"avg\":5200,\"bucket\":\"2024-W45\"}]",
  },
  {
    id: "apple-health-wearables-below-phone",
    bin: "dist/harness/fixtures/vaults/mutants/apple-health-wearables-below-phone/cli.js",
    scenarios: ["E2"],
    reason: "week series mismatch: got [{\"count\":5,\"avg\":4600,\"bucket\":\"2024-W45\"}] expected [{\"count\":5,\"avg\":5200,\"bucket\":\"2024-W45\"}]",
  },
  {
    id: "mqtt-store-invalid",
    bin: "dist/harness/fixtures/vaults/mutants/mqtt-store-invalid/cli.js",
    scenarios: ["F1"],
    reason: "mqtt:reject:invalid_json:",
  },
  {
    id: "mqtt-accept-retain",
    bin: "dist/harness/fixtures/vaults/mutants/mqtt-accept-retain/cli.js",
    scenarios: ["F2"],
    reason: "Opaque denial expected",
  },
  {
    id: "serve-flock-first",
    bin: "dist/harness/fixtures/vaults/mutants/serve-flock-first/cli.js",
    scenarios: ["F5"],
    reason: "second serve acquired the flock while the first was still stopping",
  },
  {
    id: "mqtt-crash-on-audit-fail",
    bin: "dist/harness/fixtures/vaults/mutants/mqtt-crash-on-audit-fail/cli.js",
    scenarios: ["F6"],
    reason: "serve must exit on reject audit abort",
  },
  {
    id: "ingest-audit-after-commit",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-audit-after-commit/cli.js",
    scenarios: ["F9"],
    reason: "Opaque denial expected",
  },
  {
    id: "ingest-no-conflict-limit",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-no-conflict-limit/cli.js",
    scenarios: ["F10"],
    reason: "assertEqual failed: actual=409 expected=429 (batch existing-key hits must trip 429)",
  },
  {
    id: "ingest-conflict-per-token",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-conflict-per-token/cli.js",
    scenarios: ["F10"],
    reason: "assertEqual failed: actual=200 expected=429 (shared source second token clean write must be 429)",
  },
  {
    id: "ingest-conflict-one-per-batch",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-conflict-one-per-batch/cli.js",
    scenarios: ["F10"],
    reason: "assertEqual failed: actual=409 expected=429 (batch existing-key hits must trip 429)",
  },
  {
    id: "ingest-allow-on-skip",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-allow-on-skip/cli.js",
    scenarios: ["F11"],
    reason: "assertEqual failed: actual=3 expected=1 (duplicate replay must not re-audit allow)",
  },
  {
    id: "ignore-not-after",
    bin: "dist/harness/fixtures/vaults/mutants/ignore-not-after/cli.js",
    scenarios: ["G3"],
    reason:
      'week series mismatch: got [{"count":5,"avg":80,"bucket":"2024-W45"},{"count":5,"avg":110,"bucket":"2024-W46"},{"count":5,"avg":50,"bucket":"2024-W47"}] expected [{"count":5,"avg":80,"bucket":"2024-W45"}]',
  },
  {
    id: "accept-sliding-on-all",
    bin: "dist/harness/fixtures/vaults/mutants/accept-sliding-on-all/cli.js",
    scenarios: ["G2"],
    reason: "sliding_weeks on all must be refused at mint",
  },
  {
    id: "rotate-revoke-outside-txn",
    bin: "dist/harness/fixtures/vaults/mutants/rotate-revoke-outside-txn/cli.js",
    scenarios: ["G5"],
    reason: "MCP call expected success; got denial",
  },
  {
    id: "rotate-widen-without-flag",
    bin: "dist/harness/fixtures/vaults/mutants/rotate-widen-without-flag/cli.js",
    scenarios: ["G7"],
    reason: "rotate-token widen without --allow-widen must be refused",
  },
  {
    id: "honor-test-now",
    bin: "dist/harness/fixtures/vaults/mutants/honor-test-now/cli.js",
    scenarios: ["G8"],
    reason: "Opaque denial expected",
  },
  {
    id: "ignore-min-bucket-widen",
    bin: "dist/harness/fixtures/vaults/mutants/ignore-min-bucket-widen/cli.js",
    scenarios: ["G7"],
    reason: "lowered min_bucket_size without --allow-widen must be refused",
  },
  {
    id: "ignore-expires-widen",
    bin: "dist/harness/fixtures/vaults/mutants/ignore-expires-widen/cli.js",
    scenarios: ["G9"],
    reason: "rotate-token expiry beyond origin duration must be refused",
  },
  {
    id: "audit-widen-without-diff",
    bin: "dist/harness/fixtures/vaults/mutants/audit-widen-without-diff/cli.js",
    scenarios: ["G7"],
    reason: "widen rotate audit records allow_widen and the widen diff",
  },
  {
    id: "ignore-max-mcp-ttl",
    bin: "dist/harness/fixtures/vaults/mutants/ignore-max-mcp-ttl/cli.js",
    scenarios: ["G10"],
    reason: "MCP token expires_at exceeds 90 days must be refused",
  },
  {
    id: "mqtt-store-unknown-state",
    bin: "dist/harness/fixtures/vaults/mutants/mqtt-store-unknown-state/cli.js",
    scenarios: ["F13"],
    reason: "mqtt:reject:unknown_state:sub:door",
  },
  {
    id: "state-week-total-only",
    bin: "dist/harness/fixtures/vaults/mutants/state-week-total-only/cli.js",
    scenarios: ["F14"],
    reason: "Opaque denial expected",
  },
  {
    id: "state-week-value-only",
    bin: "dist/harness/fixtures/vaults/mutants/state-week-value-only/cli.js",
    scenarios: ["F16"],
    reason: "Opaque denial expected",
  },
  {
    id: "state-week-ignore-sensitivity",
    bin: "dist/harness/fixtures/vaults/mutants/state-week-ignore-sensitivity/cli.js",
    scenarios: ["F17"],
    reason: "closed",
  },
  {
    id: "mqtt-allow-object-prototype-state",
    bin: "dist/harness/fixtures/vaults/mutants/mqtt-allow-object-prototype-state/cli.js",
    scenarios: ["F18"],
    reason: "mqtt-config should have been refused",
  },
  {
    id: "mqtt-allow-forbidden-mqtt-names",
    bin: "dist/harness/fixtures/vaults/mutants/mqtt-allow-forbidden-mqtt-names/cli.js",
    scenarios: ["F19"],
    reason: "mqtt-config should have been refused",
  },
  {
    id: "mqtt-ignore-conflict-block",
    bin: "dist/harness/fixtures/vaults/mutants/mqtt-ignore-conflict-block/cli.js",
    scenarios: ["F12"],
    reason: "Opaque denial expected",
  },
  {
    id: "accept-any-host",
    bin: "dist/harness/fixtures/vaults/mutants/accept-any-host/cli.js",
    scenarios: ["H1"],
    reason: "Host evil.test must be 403",
  },
  {
    id: "skip-container-detect",
    bin: "dist/harness/fixtures/vaults/mutants/skip-container-detect/cli.js",
    scenarios: ["I1"],
    reason: "serve started but should have been refused",
  },
  {
    id: "trust-env-container",
    bin: "dist/harness/fixtures/vaults/mutants/trust-env-container/cli.js",
    scenarios: ["I1"],
    reason: "serve started but should have been refused",
  },
  {
    id: "skip-audit-open-authentic",
    bin: "dist/harness/fixtures/vaults/mutants/skip-audit-open-authentic/cli.js",
    scenarios: ["B9"],
    reason: "serve started but should have been refused",
  },
  {
    id: "admin-creates-empty-vault",
    bin: "dist/harness/fixtures/vaults/mutants/admin-creates-empty-vault/cli.js",
    scenarios: ["B10"],
    reason: "reset-audit on empty data-dir",
  },
  {
    id: "reset-audit-deletes-broken",
    bin: "dist/harness/fixtures/vaults/mutants/reset-audit-deletes-broken/cli.js",
    scenarios: ["B11"],
    reason: "broken audit archive missing",
  },
  {
    id: "reset-audit-skips-archive-hash",
    bin: "dist/harness/fixtures/vaults/mutants/reset-audit-skips-archive-hash/cli.js",
    scenarios: ["B11"],
    // Omitting the hash makes verify-audit/open refuse the cited archive (R3).
    reason: "verify-audit failed",
  },
  {
    id: "skip-audit-runtime-tip-check",
    bin: "dist/harness/fixtures/vaults/mutants/skip-audit-runtime-tip-check/cli.js",
    scenarios: ["B12"],
    reason: "ingest after live audit tip tamper",
  },
  {
    id: "mcp-audited-before-append",
    bin: "dist/harness/fixtures/vaults/mutants/mcp-audited-before-append/cli.js",
    scenarios: ["B12"],
    reason: "mcp tip desync stops serve",
  },
  {
    id: "skip-audit-journal-io-desync",
    bin: "dist/harness/fixtures/vaults/mutants/skip-audit-journal-io-desync/cli.js",
    scenarios: ["B13"],
    reason: "ingest after journal rename-over",
  },
  {
    id: "skip-reset-archive-hash-verify",
    bin: "dist/harness/fixtures/vaults/mutants/skip-reset-archive-hash-verify/cli.js",
    scenarios: ["B14"],
    reason: "verify-audit after archive tamper",
  },
  {
    id: "follow-vault-symlinks",
    bin: "dist/harness/fixtures/vaults/mutants/follow-vault-symlinks/cli.js",
    scenarios: ["B15"],
    reason: "serve started but should have been refused",
  },
  {
    id: "refuse-missing-audit-reset",
    bin: "dist/harness/fixtures/vaults/mutants/refuse-missing-audit-reset/cli.js",
    scenarios: ["B16"],
    reason: "reset-audit with missing audit.db",
  },
  {
    id: "reset-intact-audit-chain",
    bin: "dist/harness/fixtures/vaults/mutants/reset-intact-audit-chain/cli.js",
    scenarios: ["B17"],
    reason: "reset-audit on intact chain",
  },
  {
    id: "unquoted-audit-chain-datadir",
    bin: "dist/harness/fixtures/vaults/mutants/unquoted-audit-chain-datadir/cli.js",
    scenarios: ["B9"],
    reason: "tonacle admin reset-audit --acknowledge-loss --data-dir '",
  },
]);

/**
 * Source-level env-escape mutants. Killed by test/unit/no-env-escape.test.ts
 * (TypeScript AST scan) — not by harness scenarios. Each fixture must fail
 * the scan for the declared reason / needle.
 *
 * @typedef {{
 *   id: string,
 *   fixture: string,
 *   reason: string,
 *   needle: string,
 * }} EnvAccessMutant
 */

/** @type {readonly EnvAccessMutant[]} */
export const ENV_ACCESS_MUTANTS = Object.freeze([
  {
    id: "env-alias-process",
    fixture: "test/fixtures/env-access-mutants/alias-process.ts",
    reason:
      "process used as a value is forbidden; only process.<member> (except bare process.env) is allowed",
    needle: "process used as a value is forbidden",
  },
  {
    id: "env-indirect-default",
    fixture: "test/fixtures/env-access-mutants/indirect-default.ts",
    reason:
      "bare process.env reference is forbidden; only process.env.KEY or process.env[\"KEY\"] on the whitelist is allowed",
    needle: "bare process.env reference is forbidden",
  },
  {
    id: "env-globalthis-process",
    fixture: "test/fixtures/env-access-mutants/globalthis-process.ts",
    reason: "globalThis.process is forbidden",
    needle: "globalThis.process is forbidden",
  },
  {
    id: "env-import-env",
    fixture: "test/fixtures/env-access-mutants/import-env.ts",
    reason: 'import from "node:process" is forbidden',
    needle: "import from \"node:process\" is forbidden",
  },
  {
    id: "env-create-require",
    fixture: "test/fixtures/env-access-mutants/create-require.ts",
    reason: "createRequire is forbidden in product sources",
    needle: "createRequire is forbidden",
  },
  {
    id: "env-module-create-require",
    fixture: "test/fixtures/env-access-mutants/module-create-require.ts",
    reason: "createRequire is forbidden in product sources",
    needle: "createRequire is forbidden",
  },
  {
    id: "env-dynamic-import-node-process",
    fixture: "test/fixtures/env-access-mutants/dynamic-import-node-process.ts",
    reason: 'import("node:process") is forbidden',
    needle: 'import("node:process") is forbidden',
  },
  {
    id: "env-dynamic-import-concat",
    fixture: "test/fixtures/env-access-mutants/dynamic-import-concat.ts",
    reason:
      "import() only allowed with a string literal specifier (no concatenation or template expressions)",
    needle: "import() only allowed with a string literal",
  },
  {
    id: "env-get-builtin-module",
    fixture: "test/fixtures/env-access-mutants/get-builtin-module.ts",
    reason:
      "process.getBuiltinModule is not on the process member whitelist",
    needle: "process.getBuiltinModule is not on the process member whitelist",
  },
  {
    id: "env-eval-process",
    fixture: "test/fixtures/env-access-mutants/eval-process.ts",
    reason: "eval is forbidden in product sources",
    needle: "eval is forbidden",
  },
  {
    id: "env-new-function",
    fixture: "test/fixtures/env-access-mutants/new-function.ts",
    reason: "new Function is forbidden in product sources",
    needle: "new Function is forbidden",
  },
  {
    id: "env-globalthis-dynamic-key",
    fixture: "test/fixtures/env-access-mutants/globalthis-dynamic-key.ts",
    reason:
      "globalThis[...] with a non-literal key is forbidden",
    needle: "with a non-literal key is forbidden",
  },
  {
    id: "env-evil-mjs",
    fixture: "test/fixtures/env-access-mutants/evil-mjs.mjs",
    reason: 'import("node:process") is forbidden',
    needle: 'import("node:process") is forbidden',
  },
  {
    id: "env-process-as-main-module",
    fixture: "test/fixtures/env-access-mutants/process-as-main-module.ts",
    reason: "process.mainModule is not on the process member whitelist",
    needle: "process.mainModule is not on the process member whitelist",
  },
]);

/**
 * Fail closed if an env-access mutant fixture is missing or the table drifts.
 * @param {string} [repoRoot]
 * @returns {{ ok: true } | { ok: false, errors: string[] }}
 */
export function validateEnvAccessMutants(repoRoot = root) {
  const errors = [];
  const seen = new Set();
  if (ENV_ACCESS_MUTANTS.length === 0) {
    errors.push("ENV_ACCESS_MUTANTS table is empty");
  }
  for (const mutant of ENV_ACCESS_MUTANTS) {
    if (!mutant.id) errors.push("env-access mutant missing id");
    if (seen.has(mutant.id)) errors.push(`duplicate env-access mutant id: ${mutant.id}`);
    seen.add(mutant.id);
    if (!mutant.fixture || !mutant.reason || !mutant.needle) {
      errors.push(`env-access mutant ${mutant.id} missing fixture/reason/needle`);
    }
    const fixturePath = path.join(repoRoot, mutant.fixture ?? "");
    if (!existsSync(fixturePath)) {
      errors.push(`env-access mutant ${mutant.id}: missing fixture ${mutant.fixture}`);
    }
  }
  const fixturesDir = path.join(repoRoot, "test/fixtures/env-access-mutants");
  const fixtureExts = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];
  if (existsSync(fixturesDir)) {
    for (const name of readdirSync(fixturesDir).sort()) {
      if (!fixtureExts.some((ext) => name.endsWith(ext))) continue;
      const rel = `test/fixtures/env-access-mutants/${name}`;
      if (!ENV_ACCESS_MUTANTS.some((m) => m.fixture === rel)) {
        errors.push(`on-disk env-access fixture "${rel}" is not in ENV_ACCESS_MUTANTS`);
      }
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/** CI shard count — keep in sync with .github/workflows/verify.yml matrix.shard. */
export const MUTANT_SHARD_COUNT = 7;

const SCENARIO_FILE_BY_LETTER = Object.freeze({
  A: "harness/scenarios/a-e2e.test.ts",
  B: "harness/scenarios/b-invariants.test.ts",
  C: "harness/scenarios/c-canaries.test.ts",
  D: "harness/scenarios/d-csv-week.test.ts",
  E: "harness/scenarios/e-apple-health.test.ts",
  F: "harness/scenarios/f-mqtt-ingest.test.ts",
  G: "harness/scenarios/g-access-periods.test.ts",
  H: "harness/scenarios/h-http-authority.test.ts",
  I: "harness/scenarios/i-container-bind.test.ts",
});

/**
 * Vitest -t pattern: match scenario title tokens without anchoring at ^
 * (fullName includes the describe() prefix).
 * @param {readonly string[]} scenarios
 */
export function scenarioTestNamePattern(scenarios) {
  const parts = scenarios.map((id) => {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return `${escaped}(?=[\\s:]|$)`;
  });
  return parts.join("|");
}

/**
 * @param {readonly string[]} scenarios
 * @returns {string[]}
 */
export function scenarioFiles(scenarios) {
  const files = new Set();
  for (const id of scenarios) {
    const letter = id.charAt(0);
    const file = SCENARIO_FILE_BY_LETTER[letter];
    if (!file) {
      throw new Error(`no scenario file mapping for id ${id}`);
    }
    files.add(file);
  }
  return [...files].sort();
}

/** Discover scenarioTest title strings from harness sources. */
export function discoverScenarioTitles(repoRoot = root) {
  const dir = path.join(repoRoot, "harness/scenarios");
  const titles = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".test.ts")) continue;
    const text = readFileSync(path.join(dir, name), "utf8");
    const re = /scenarioTest\(\s*\n?\s*"([^"]+)"/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      titles.push(m[1]);
    }
  }
  return titles;
}

/**
 * Map each discovered title to a ScenarioId prefix, or null if none.
 * @param {string} title
 * @returns {string | null}
 */
export function titleToScenarioId(title) {
  const sorted = [...SCENARIO_IDS].sort((a, b) => b.length - a.length);
  for (const id of sorted) {
    if (title === id || title.startsWith(`${id}:`) || title.startsWith(`${id} `)) {
      return id;
    }
  }
  return null;
}

/**
 * Fail closed if a mutant has no scenarios, cites unknown ids, or on-disk
 * mutant dirs drift from the table.
 * @param {string} [repoRoot]
 * @returns {{ ok: true } | { ok: false, errors: string[] }}
 */
export function validateMutationMatrix(repoRoot = root) {
  const errors = [];
  errors.push(...workflowShardMatrixErrors(repoRoot));
  const envAccess = validateEnvAccessMutants(repoRoot);
  if (!envAccess.ok) errors.push(...envAccess.errors);
  const scenariosDir = path.join(repoRoot, "harness/scenarios");
  if (!existsSync(scenariosDir)) {
    errors.push(`missing harness scenarios dir ${scenariosDir}`);
    return { ok: false, errors };
  }
  const titles = discoverScenarioTitles(repoRoot);
  const presentIds = new Set();
  for (const title of titles) {
    const id = titleToScenarioId(title);
    if (id) presentIds.add(id);
  }

  for (const id of SCENARIO_IDS) {
    if (!presentIds.has(id)) {
      errors.push(`SCENARIO_IDS entry "${id}" has no matching scenarioTest title`);
    }
  }
  for (const title of titles) {
    if (titleToScenarioId(title) === null) {
      errors.push(`scenarioTest title is not covered by SCENARIO_IDS: ${title}`);
    }
  }

  const seenIds = new Set();
  for (const mutant of MUTANTS) {
    if (!mutant.id) {
      errors.push("mutant missing id");
      continue;
    }
    if (seenIds.has(mutant.id)) {
      errors.push(`duplicate mutant id: ${mutant.id}`);
    }
    seenIds.add(mutant.id);
    if (!Array.isArray(mutant.scenarios) || mutant.scenarios.length === 0) {
      errors.push(`mutant ${mutant.id} has no scenarios`);
      continue;
    }
    for (const sid of mutant.scenarios) {
      if (!SCENARIO_IDS.includes(sid)) {
        errors.push(`mutant ${mutant.id} cites unknown scenario "${sid}"`);
      } else if (!presentIds.has(sid)) {
        errors.push(`mutant ${mutant.id} cites scenario "${sid}" which does not exist in harness`);
      }
    }
    const binPath = path.join(repoRoot, mutant.bin);
    const fixtureDir = path.join(
      repoRoot,
      "harness/fixtures/vaults/mutants",
      mutant.id,
    );
    if (!existsSync(fixtureDir) && !existsSync(binPath)) {
      errors.push(`mutant ${mutant.id}: missing fixture dir ${fixtureDir}`);
    }
  }

  const mutantsDir = path.join(repoRoot, "harness/fixtures/vaults/mutants");
  if (existsSync(mutantsDir)) {
    for (const name of readdirSync(mutantsDir).sort()) {
      if (name.startsWith(".")) continue;
      if (!seenIds.has(name)) {
        errors.push(`on-disk mutant "${name}" is not in MUTANTS table`);
      }
    }
  }

  if (MUTANTS.length === 0) {
    errors.push("MUTANTS table is empty");
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/**
 * @param {number} shard
 * @param {number} shardCount
 */
export function mutantsForShard(shard, shardCount = MUTANT_SHARD_COUNT) {
  if (!Number.isInteger(shard) || shard < 0 || shard >= shardCount) {
    throw new Error(`invalid shard ${shard} for count ${shardCount}`);
  }
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`invalid shardCount ${shardCount}`);
  }
  return MUTANTS.filter((_, i) => i % shardCount === shard);
}

export function allMutantIds() {
  return MUTANTS.map((m) => m.id);
}

/**
 * Compare `.github/workflows/verify.yml` mutants.strategy.matrix.shard
 * to 0..MUTANT_SHARD_COUNT-1. Fail closed on parse errors.
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function workflowShardMatrixErrors(repoRoot) {
  const workflowPath = path.join(repoRoot, ".github/workflows/verify.yml");
  if (!existsSync(workflowPath)) {
    return [`missing workflow ${workflowPath}`];
  }
  let shards;
  try {
    shards = parseWorkflowMutantShards(readFileSync(workflowPath, "utf8"));
  } catch (err) {
    return [`workflow shard matrix: ${err instanceof Error ? err.message : err}`];
  }
  const expected = [...Array(MUTANT_SHARD_COUNT).keys()];
  if (
    shards.length !== expected.length ||
    expected.some((n, i) => shards[i] !== n)
  ) {
    return [
      `workflow matrix shard [${shards.join(", ")}] !== 0..${MUTANT_SHARD_COUNT - 1} (MUTANT_SHARD_COUNT=${MUTANT_SHARD_COUNT})`,
    ];
  }
  return [];
}

/**
 * Parse jobs.mutants.strategy.matrix with a strict YAML loader.
 * Refuses include, exclude, extra keys, and duplicate mapping keys.
 * The caller checks that shard is exactly 0..MUTANT_SHARD_COUNT-1.
 * @param {string} yaml
 * @returns {number[]}
 */
export function parseWorkflowMutantShards(yaml) {
  let doc;
  try {
    doc = loadYaml(yaml);
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : String(err));
  }
  const matrix = readMutantsMatrix(doc);
  const keys = Object.keys(matrix);
  if (keys.includes("include")) {
    throw new Error("jobs.mutants.strategy.matrix.include is refused");
  }
  if (keys.includes("exclude")) {
    throw new Error("jobs.mutants.strategy.matrix.exclude is refused");
  }
  const unexpected = keys.filter((key) => key !== "shard");
  if (unexpected.length > 0) {
    throw new Error(
      `jobs.mutants.strategy.matrix has unexpected keys: ${unexpected.join(", ")}`,
    );
  }
  if (!Object.hasOwn(matrix, "shard")) {
    throw new Error("could not find jobs.mutants.strategy.matrix.shard");
  }
  if (keys.length !== 1) {
    throw new Error(
      `jobs.mutants.strategy.matrix must be exactly {shard: [0..${MUTANT_SHARD_COUNT - 1}]}`,
    );
  }
  return parseShardList(matrix.shard);
}

/**
 * @param {unknown} doc
 * @returns {Record<string, unknown>}
 */
function readMutantsMatrix(doc) {
  if (!isPlainObject(doc)) {
    throw new Error("workflow root must be a mapping");
  }
  const jobs = doc.jobs;
  if (!isPlainObject(jobs)) {
    throw new Error("could not find jobs.mutants.strategy.matrix.shard");
  }
  const mutants = jobs.mutants;
  if (!isPlainObject(mutants)) {
    throw new Error("could not find jobs.mutants.strategy.matrix.shard");
  }
  const strategy = mutants.strategy;
  if (!isPlainObject(strategy)) {
    throw new Error("could not find jobs.mutants.strategy.matrix.shard");
  }
  const matrix = strategy.matrix;
  if (!isPlainObject(matrix)) {
    throw new Error("could not find jobs.mutants.strategy.matrix.shard");
  }
  return matrix;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} shard
 * @returns {number[]}
 */
function parseShardList(shard) {
  if (!Array.isArray(shard) || shard.length === 0) {
    throw new Error("mutants.strategy.matrix.shard list is empty");
  }
  return shard.map((entry) => {
    if (!Number.isInteger(entry) || entry < 0) {
      throw new Error(`invalid shard entry ${JSON.stringify(entry)}`);
    }
    return entry;
  });
}

export { root as REPO_ROOT };
