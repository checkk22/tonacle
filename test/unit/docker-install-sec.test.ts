/**
 * Static invariants for the Docker install surface (B1/R1/R2/D1).
 * Fail on b14fb6e for: TONACLE_IN_CONTAINER env, missing force-push gitleaks
 * fallback, missing getent/secrets 0700 docs, master-key without O_NOFOLLOW.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function read(rel: string): string {
  return readFileSync(path.join(root, rel), "utf8");
}

describe("docker install security invariants", () => {
  it("R2: image USER 10001, no cap_add, /data 0700; docs getent + secrets 0700", () => {
    const dockerfile = read("Dockerfile");
    expect(dockerfile).toMatch(/^\s*USER\s+10001\s*$/m);
    expect(dockerfile).not.toMatch(/^\s*USER\s+root\s*$/m);
    expect(dockerfile).not.toMatch(/TONACLE_IN_CONTAINER\s*=/);
    expect(dockerfile).toMatch(/--container-bind-any/);
    expect(dockerfile).toMatch(/--master-key-file",\s*"\/run\/secrets\/master_key"/);
    expect(dockerfile).toMatch(/chown 10001:10001 \/data/);
    expect(dockerfile).toMatch(/chmod 0700 \/data/);
    expect(dockerfile).not.toMatch(/setpriv/);

    const compose = read("docker-compose.yml");
    expect(compose).toMatch(/cap_drop:\s*\n\s*-\s*ALL/);
    expect(compose).not.toMatch(/cap_add:/);
    expect(compose).toMatch(/chown 10001:10001/);
    expect(compose).toMatch(/chmod 0400/);

    const entry = read("docker/entrypoint.sh");
    expect(entry).not.toMatch(/setpriv|CHOWN|DAC_OVERRIDE/);
    expect(entry).toMatch(/id -u/);
    expect(entry).toMatch(/chown 10001:10001/);

    const readme = read("README.md");
    expect(readme).toMatch(/getent passwd 10001/);
    expect(readme).toMatch(/chmod 0700 secrets/);
    expect(readme).toMatch(/jamais.*uid.*10001|uid `10001`.*client/i);
  });

  it("B1: no env-based container trust; markers + container-bind-any only", () => {
    const http = read("src/vault/http.ts");
    expect(http).not.toMatch(/process\.env/);
    expect(http).toMatch(/lstatSync/);
    expect(http).toMatch(/\/\.dockerenv/);
    expect(http).toMatch(/\/run\/\.containerenv/);
    expect(http).toMatch(/uid === 0/);

    const dockerfile = read("Dockerfile");
    expect(dockerfile).toMatch(/--http-bind",\s*"0\.0\.0\.0"/);
    expect(dockerfile).toMatch(/--container-bind-any/);
    expect(dockerfile).not.toMatch(/TONACLE_IN_CONTAINER\s*=/);

    const readme = read("README.md");
    expect(readme).toMatch(/container-bind-any/);
    expect(readme).toMatch(/\.dockerenv|containerenv/);
    expect(readme).not.toMatch(/TONACLE_IN_CONTAINER\s*=/);
  });

  it("R1: gitleaks force-push fallback + empty-range refuse", () => {
    expect(existsSync(path.join(root, ".gitleaksignore"))).toBe(false);

    const cfg = read(".gitleaks.toml");
    expect(cfg).toMatch(/condition\s*=\s*"AND"/);
    expect(cfg).toMatch(/targetRules\s*=/);
    expect(cfg).toMatch(/\(\^\|\/\)\(harness\|test\)\//);
    expect(cfg).not.toMatch(/fingerprints\s*=/);

    const wf = read(".github/workflows/gitleaks.yml");
    expect(wf).toMatch(/fetch-depth:\s*0/);
    expect(wf).toMatch(/git cat-file -e/);
    expect(wf).toMatch(/0 commits scanned/);
    expect(wf).toMatch(/RANGE="--all"/);
    expect(wf).toMatch(/gitleaks-history-probe\.mjs/);

    expect(existsSync(path.join(root, "scripts/gitleaks-history-probe.mjs"))).toBe(true);
    const probe = read("scripts/gitleaks-history-probe.mjs");
    expect(probe).toMatch(/missing-before-commit|danglingBefore|aaaaaaaa/);
  });

  it("D1: master-key O_NOFOLLOW; isolation doc minimal policy", () => {
    const keys = read("src/vault/keys.ts");
    expect(keys).toMatch(/O_NOFOLLOW/);
    expect(keys).toMatch(/fstatSync/);
    expect(keys).toMatch(/symlinks refused/);

    const doc = read("docs/isoler-coffre-client-ia.md");
    expect(doc).toMatch(/max_sensitivity":\s*"secret"/);
    expect(doc).toMatch(/not_before":\s*"20\d{2}-\d{2}-\d{2}T00:00:00Z"/);
    expect(doc).toMatch(/exec -T -u 10001.*sh -c 'cat > \/tmp\/policy\.json'/s);
    expect(doc).not.toMatch(/docker cp.*policy/i);
    expect(doc).not.toMatch(/not_before":\s*"1969-/);
    expect(doc).toMatch(/\/run\/secrets\/master_key/);
    expect(doc).toMatch(/jamais.*uid `10001`|uid `10001`/);
  });
});
