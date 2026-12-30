/**
 * Static invariants for the Docker install surface (B1/R1/R2/D1/D2).
 * These assertions fail on the pre-audit tip 334bd16 (USER root + cap_add,
 * no --container-bind-any, fingerprint allowlist, permissive isolation policy).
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
  it("R2: image USER 10001, no cap_add, /data 0700 for 10001, key at compose secret path", () => {
    const dockerfile = read("Dockerfile");
    expect(dockerfile).toMatch(/^\s*USER\s+10001\s*$/m);
    expect(dockerfile).not.toMatch(/^\s*USER\s+root\s*$/m);
    expect(dockerfile).toMatch(/TONACLE_IN_CONTAINER=1/);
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
  });

  it("B1: native bind gate is documented and wired in the image CMD only", () => {
    const dockerfile = read("Dockerfile");
    expect(dockerfile).toMatch(/--http-bind",\s*"0\.0\.0\.0"/);
    expect(dockerfile).toMatch(/--container-bind-any/);

    const readme = read("README.md");
    expect(readme).toMatch(/container-bind-any/);
    expect(readme).toMatch(/loopback|127\.0\.0\.1/);
    expect(readme).toMatch(/reverse proxy TLS|proxy TLS/i);
    expect(readme).not.toMatch(/\/tmp\/tonacle-master-key/);
  });

  it("R1: gitleaks scans history with exact-value allowlist under harness|test only", () => {
    expect(existsSync(path.join(root, ".gitleaksignore"))).toBe(false);

    const cfg = read(".gitleaks.toml");
    expect(cfg).toMatch(/condition\s*=\s*"AND"/);
    expect(cfg).toMatch(/targetRules\s*=/);
    expect(cfg).toMatch(/\(\^\|\/\)\(harness\|test\)\//);
    for (const v of [
      "CANARY_SECRET_7f3a9c2e1b84d056",
      "test-master-passphrase-NOT-FOR-PRODUCTION",
      "FR7630006000011234567890189",
      "harness-mqtt-password",
    ]) {
      expect(cfg).toContain(v);
    }
    expect(cfg).not.toMatch(/fingerprints\s*=/);

    const wf = read(".github/workflows/gitleaks.yml");
    expect(wf).toMatch(/fetch-depth:\s*0/);
    expect(wf).toMatch(/base\.sha|PR_BASE/);
    expect(wf).toMatch(/PUSH_BEFORE|before/);
    expect(wf).toMatch(/gitleaks-history-probe\.mjs/);
    expect(wf).toMatch(/--log-opts=/);

    expect(existsSync(path.join(root, "scripts/gitleaks-history-probe.mjs"))).toBe(true);
  });

  it("D1: isolation doc uses minimal policy and exec -T cat, not docker cp", () => {
    const doc = read("docs/isoler-coffre-client-ia.md");
    // Health floor is secret — lowest usable max_sensitivity for that domain.
    expect(doc).toMatch(/max_sensitivity":\s*"secret"/);
    expect(doc).toMatch(/not_before":\s*"20\d{2}-\d{2}-\d{2}T00:00:00Z"/);
    expect(doc).toMatch(/expires_at":\s*"20\d{2}-\d{2}-\d{2}T/);
    expect(doc).toMatch(/exec -T -u 10001.*sh -c 'cat > \/tmp\/policy\.json'/s);
    expect(doc).not.toMatch(/docker cp.*policy/i);
    expect(doc).not.toMatch(/not_before":\s*"1969-/);
    expect(doc).not.toMatch(/expires_at":\s*"2099-/);
    expect(doc).toMatch(/\/run\/secrets\/master_key/);
  });
});
