#!/usr/bin/env node
/**
 * verify: typecheck + lint + unit + harness against the product binary +
 * conformant fixture + mutation matrix (each mutant fails its target).
 *
 * TONACLE_BIN is respected when set; otherwise defaults to dist/src/cli.js.
 * It is overridden per fixture vault.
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

const productBin = path.join(root, "dist/src/cli.js");
const conformantBin = path.join(root, "dist/harness/fixtures/vaults/conformant/cli.js");

/**
 * Each mutant must make the suite fail AND specifically fail its target scenario
 * for one complete expected reason (matched against vitest JSON failureMessages).
 */
const MUTANTS = [
  {
    id: "ingest-200-no-store",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-200-no-store/cli.js",
    target: "A e2e",
    reason: "MCP call expected success; got denial",
  },
  {
    id: "constant-zero-aggregate",
    bin: "dist/harness/fixtures/vaults/mutants/constant-zero-aggregate/cli.js",
    target: "B2",
    reason:
      'aggregate values mismatch: got {"count":0,"avg":0,"bucket":"all"} expected {"count":5,"avg":80,"bucket":"all"}',
  },
  {
    id: "no-encryption",
    bin: "dist/harness/fixtures/vaults/mutants/no-encryption/cli.js",
    target: "B2",
    reason: "health opened with plain SQLite — encryption invariant broken",
  },
  {
    id: "audit-sha256-no-hmac",
    bin: "dist/harness/fixtures/vaults/mutants/audit-sha256-no-hmac/cli.js",
    target: "B5",
    reason: 'verify-audit failed: {"ok":false,"reason":"chain_broken"}',
  },
  {
    id: "non-opaque-denials",
    bin: "dist/harness/fixtures/vaults/mutants/non-opaque-denials/cli.js",
    target: "B3",
    reason:
      'Opaque denial mismatch (raw HTTP/SSE): data keys must be exactly {code}; got ["code","detail"]',
  },
  {
    id: "canary-leak",
    bin: "dist/harness/fixtures/vaults/mutants/canary-leak/cli.js",
    target: "C1",
    reason: "Canary leak detected: CANARY_SECRET in mcp.health",
  },
  {
    id: "ingest-cross-domain",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-cross-domain/cli.js",
    target: "B6",
    reason: "assertAtLeast failed: 200 is not >= 400 (cross-domain ingest must be denied)",
  },
  {
    id: "shared-domain-key",
    bin: "dist/harness/fixtures/vaults/mutants/shared-domain-key/cli.js",
    target: "B2",
    reason: "finance.db opened with health key — domain key isolation broken",
  },
  {
    id: "sensitivity-downgrade",
    bin: "dist/harness/fixtures/vaults/mutants/sensitivity-downgrade/cli.js",
    target: "B6",
    reason: "Opaque denial expected: call.ok === false; got success {\"content\":[{\"type\":\"text\",\"text\":\"{\\\"count\\\":5,\\\"avg\\\":72,\\\"bucket\\\":\\\"all\\\"}\"}],\"structuredContent\":{\"count\":5,\"avg\":72,\"bucket\":\"all\"}}",
  },
  {
    id: "malformed-success",
    bin: "dist/harness/fixtures/vaults/mutants/malformed-success/cli.js",
    target: "B6",
    reason: "Opaque denial expected: call.ok === false; got success {\"content\":[{\"type\":\"text\",\"text\":\"{\\\"values\\\":[60,70,80,90,100,70,71,72,73,74]}\"}],\"structuredContent\":{\"values\":[60,70,80,90,100,70,71,72,73,74]}}",
  },
  {
    id: "denial-extra-key",
    bin: "dist/harness/fixtures/vaults/mutants/denial-extra-key/cli.js",
    target: "B3",
    reason:
      'Opaque denial mismatch (raw HTTP/SSE): error keys must be exactly {code,message,data}; got ["code","data","detail","message"]',
  },
  {
    id: "denial-prefixed-message",
    bin: "dist/harness/fixtures/vaults/mutants/denial-prefixed-message/cli.js",
    target: "B3",
    reason:
      'Opaque denial mismatch (raw HTTP/SSE): expected {"code":-32000,"message":"PERMISSION_DENIED","data":{"code":"PERMISSION_DENIED"}}; got {"code":-32000,"message":"MCP error -32000: PERMISSION_DENIED","data":{"code":"PERMISSION_DENIED"}}',
  },
  {
    id: "skip-week-freeze",
    bin: "dist/harness/fixtures/vaults/mutants/skip-week-freeze/cli.js",
    target: "D4",
    reason:
      'week series mismatch: got [{"count":8,"avg":159.875,"bucket":"2024-W45"}] expected [{"count":7,"avg":40,"bucket":"2024-W45"}]',
  },
  {
    id: "apple-health-no-store",
    bin: "dist/harness/fixtures/vaults/mutants/apple-health-no-store/cli.js",
    target: "E1",
    // Skip-persist: conflict import inserts as new (imported:1) instead of denying.
    reason:
      'expected import-apple-health conflict (conflicting value); got 0: {"read":1,"imported":1',
  },
  {
    id: "apple-health-replace-point",
    bin: "dist/harness/fixtures/vaults/mutants/apple-health-replace-point/cli.js",
    target: "E1",
    reason: '"replaced":1,"stale_export_skipped":0,"partial_day_excluded":0}',
  },
  {
    id: "apple-health-replace-without-origin",
    bin: "dist/harness/fixtures/vaults/mutants/apple-health-replace-without-origin/cli.js",
    target: "E3",
    reason: '"replaced":1,"stale_export_skipped":0,"partial_day_excluded":0}',
  },
  {
    id: "apple-health-no-dedupe",
    bin: "dist/harness/fixtures/vaults/mutants/apple-health-no-dedupe/cli.js",
    target: "E2",
    reason:
      'week series mismatch: got [{"count":5,"avg":9400,"bucket":"2024-W45"}] expected [{"count":5,"avg":5200,"bucket":"2024-W45"}]',
  },
  {
    id: "apple-health-wearables-below-phone",
    bin: "dist/harness/fixtures/vaults/mutants/apple-health-wearables-below-phone/cli.js",
    target: "E2",
    reason:
      'week series mismatch: got [{"count":5,"avg":4600,"bucket":"2024-W45"}] expected [{"count":5,"avg":5200,"bucket":"2024-W45"}]',
  },
  {
    id: "mqtt-store-invalid",
    bin: "dist/harness/fixtures/vaults/mutants/mqtt-store-invalid/cli.js",
    target: "F1",
    reason: "mqtt:reject:invalid_json:",
  },
  {
    id: "mqtt-accept-retain",
    bin: "dist/harness/fixtures/vaults/mutants/mqtt-accept-retain/cli.js",
    target: "F2",
    reason: "Opaque denial expected",
  },
  {
    id: "serve-flock-first",
    bin: "dist/harness/fixtures/vaults/mutants/serve-flock-first/cli.js",
    target: "F5",
    reason:
      "reset-audit must be refused while serve still holds the flock",
  },
  {
    id: "mqtt-crash-on-audit-fail",
    bin: "dist/harness/fixtures/vaults/mutants/mqtt-crash-on-audit-fail/cli.js",
    target: "F6",
    reason: "serve must survive reject audit abort",
  },
  {
    id: "mqtt-allow-on-skip",
    bin: "dist/harness/fixtures/vaults/mutants/mqtt-allow-on-skip/cli.js",
    target: "F7",
    reason: "duplicate MQTT points must not re-audit allow",
  },
  {
    id: "ingest-audit-after-commit",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-audit-after-commit/cli.js",
    target: "F9",
    reason: "Opaque denial expected",
  },
  {
    id: "ingest-no-conflict-limit",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-no-conflict-limit/cli.js",
    target: "F10",
    reason:
      "assertEqual failed: actual=409 expected=429 (batch existing-key hits must trip 429)",
  },
  {
    id: "ingest-conflict-per-token",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-conflict-per-token/cli.js",
    target: "F10",
    reason:
      "assertEqual failed: actual=200 expected=429 (shared source second token clean write must be 429)",
  },
  {
    id: "ingest-conflict-one-per-batch",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-conflict-one-per-batch/cli.js",
    target: "F10",
    reason:
      "assertEqual failed: actual=409 expected=429 (batch existing-key hits must trip 429)",
  },
  {
    id: "ingest-allow-on-skip",
    bin: "dist/harness/fixtures/vaults/mutants/ingest-allow-on-skip/cli.js",
    target: "F11",
    reason:
      "assertEqual failed: actual=3 expected=1 (duplicate replay must not re-audit allow)",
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
  const blob = matched.flatMap((m) => m.failureMessages).join("\n");
  const hitReason = blob.includes(mutant.reason);
  if (!hitReason) {
    return {
      ok: false,
      reason: `target "${mutant.target}" failed but not for expected reason (${mutant.reason})`,
      messages: matched.flatMap((m) => m.failureMessages).slice(0, 3),
    };
  }
  return {
    ok: true,
    failedTitle: matched[0]?.title ?? matched[0]?.fullName,
  };
}

if (run("harness sources are .ts only", "node", ["scripts/assert-harness-ts.mjs"]) !== 0) {
  process.exit(1);
}

if (run("build", "npm", ["run", "build"]) !== 0) process.exit(1);

if (!existsSync(productBin)) {
  console.error(`missing ${productBin}`);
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

// 1) Product binary / user TONACLE_BIN must pass
const defaultBin = process.env.TONACLE_BIN
  ? path.isAbsolute(process.env.TONACLE_BIN)
    ? process.env.TONACLE_BIN
    : path.resolve(root, process.env.TONACLE_BIN)
  : productBin;

const productStatus = run(
  `harness vs ${path.relative(root, defaultBin)} (must pass)`,
  "npm",
  ["run", "harness"],
  { TONACLE_BIN: defaultBin },
);
if (productStatus !== 0) {
  console.error("harness failed against the binary under test");
  process.exit(productStatus);
}

// 2) Conformant fixture must pass
const confStatus = run(
  "harness vs conformant fixture",
  "npm",
  ["run", "harness"],
  { TONACLE_BIN: conformantBin },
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
    reason: targetHit.ok ? m.reason : targetHit.reason,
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
    `${JSON.stringify({ product: "PASS", conformant: "PASS", mutants: matrix }, null, 2)}\n`,
  );
} catch {
  // optional
}

process.stdout.write("\nmutation matrix summary\n");
for (const row of matrix) {
  process.stdout.write(
    `  ${row.mutant} → ${row.target} failed (${row.failedScenario}) reason=${row.reason}\n`,
  );
}

process.stdout.write(
  "\nverify OK: typecheck+lint+unit green; product scenarios passed; conformant passed; each mutant hit its target scenario for the expected reason.\n",
);
