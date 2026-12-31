import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  formatPolicyWidenDiff,
  policyWidenDiff,
  policyWidens,
} from "../../src/contracts/policy-widen.js";
import type { AggregateOnlyPolicy } from "../../src/contracts/policy.js";
import { openVault, type Vault } from "../../src/vault/vault.js";
import { rotateAuditTokenId } from "../../src/vault/tokens.js";

const now = new Date("2024-11-25T12:00:00.000Z");
const issuedAt = "2024-11-25T11:00:00.000Z"; // 1h before now

const week: AggregateOnlyPolicy = {
  domains: ["health"],
  kinds: ["metric"],
  allowed_fields: ["value"],
  mode: "aggregate_only",
  min_bucket_size: 5,
  max_sensitivity: "secret",
  granularity: "week",
  expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  allowed_metrics: ["heart_rate"],
  not_before: "2024-11-04T00:00:00.000Z",
};

const all: AggregateOnlyPolicy = { ...week, granularity: "all" };

function sliding(weeks: number): AggregateOnlyPolicy {
  return { ...week, granularity: "week", window: { kind: "sliding_weeks", weeks } };
}

function lineFor(previous: AggregateOnlyPolicy, next: AggregateOnlyPolicy): string {
  return formatPolicyWidenDiff(policyWidenDiff(previous, next, now, issuedAt));
}

describe("policyWidens", () => {
  it("refuses finer granularity, higher sensitivity, extras, and wider windows", () => {
    expect(policyWidens(all, week, now, issuedAt)).toBe(true);
    expect(policyWidens(week, { ...week, max_sensitivity: "top_secret" }, now, issuedAt)).toBe(
      true,
    );
    expect(
      policyWidens(week, { ...week, allowed_metrics: ["heart_rate", "steps"] }, now, issuedAt),
    ).toBe(true);
    expect(policyWidens(week, { ...week, domains: ["health", "home"] }, now, issuedAt)).toBe(true);
    expect(
      policyWidens(week, { ...week, allowed_fields: ["value", "metric"] }, now, issuedAt),
    ).toBe(true);
    expect(policyWidens(sliding(2), sliding(4), now, issuedAt)).toBe(true);
    expect(policyWidens(sliding(2), week, now, issuedAt)).toBe(true);
    expect(
      policyWidens(
        { ...week, not_after: "2024-11-18T00:00:00.000Z" },
        { ...week, not_after: "2024-11-25T00:00:00.000Z" },
        now,
        issuedAt,
      ),
    ).toBe(true);
    expect(
      policyWidens(week, { ...week, not_before: "2024-10-28T00:00:00.000Z" }, now, issuedAt),
    ).toBe(true);
    expect(
      policyWidens({ ...week, min_bucket_size: 10 }, { ...week, min_bucket_size: 5 }, now, issuedAt),
    ).toBe(true);
  });

  it("allows equal or narrower policies", () => {
    expect(policyWidens(week, week, now, issuedAt)).toBe(false);
    expect(policyWidens(week, all, now, issuedAt)).toBe(false);
    expect(policyWidens(week, { ...week, max_sensitivity: "public" }, now, issuedAt)).toBe(false);
    expect(policyWidens(sliding(4), sliding(2), now, issuedAt)).toBe(false);
    expect(
      policyWidens(week, { ...week, not_before: "2024-11-11T00:00:00.000Z" }, now, issuedAt),
    ).toBe(false);
    expect(
      policyWidens({ ...week, min_bucket_size: 5 }, { ...week, min_bucket_size: 10 }, now, issuedAt),
    ).toBe(false);
  });

  it("caps expires_at renewal at now + (expires_at - issued_at)", () => {
    const hour: AggregateOnlyPolicy = {
      ...all,
      expires_at: "2024-11-25T12:00:00.000Z", // issued 11:00 → 1h origin
    };
    const under: AggregateOnlyPolicy = {
      ...hour,
      expires_at: "2024-11-25T12:59:59.000Z", // now+1h - 1s
    };
    const over: AggregateOnlyPolicy = {
      ...hour,
      expires_at: "2024-11-25T13:00:01.000Z", // now+1h + 1s
    };
    expect(policyWidens(hour, under, now, issuedAt)).toBe(false);
    expect(policyWidens(hour, over, now, issuedAt)).toBe(true);

    const monthIssued = "2024-10-26T12:00:00.000Z"; // 30d before now
    const month: AggregateOnlyPolicy = {
      ...all,
      expires_at: "2024-11-25T12:00:00.000Z",
    };
    const monthUnder: AggregateOnlyPolicy = {
      ...month,
      expires_at: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000 - 1000).toISOString(),
    };
    const monthOver: AggregateOnlyPolicy = {
      ...month,
      expires_at: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000 + 1000).toISOString(),
    };
    expect(policyWidens(month, monthUnder, now, monthIssued)).toBe(false);
    expect(policyWidens(month, monthOver, now, monthIssued)).toBe(true);
  });

  it("does not use not_before as issued_at for the expiry bound", () => {
    const previous: AggregateOnlyPolicy = {
      ...all,
      not_before: "1969-12-29T00:00:00.000Z",
      expires_at: "2024-11-25T12:00:00.000Z", // 1h after issuedAt
    };
    const far: AggregateOnlyPolicy = {
      ...previous,
      expires_at: "2025-11-25T12:00:00.000Z",
    };
    // If not_before were misused as issued_at, duration would be huge and far would pass.
    expect(policyWidens(previous, far, now, issuedAt)).toBe(true);
  });
});

describe("formatPolicyWidenDiff", () => {
  it("names each widened dimension in the structured stderr line", () => {
    expect(lineFor(week, { ...week, domains: ["health", "home"] })).toContain('"domains":["home"]');
    expect(lineFor(week, { ...week, allowed_metrics: ["heart_rate", "steps"] })).toContain(
      '"metrics":["steps"]',
    );
    expect(lineFor(week, { ...week, allowed_fields: ["value", "metric"] })).toContain(
      '"fields":["metric"]',
    );
    expect(lineFor(week, { ...week, max_sensitivity: "top_secret" })).toContain(
      '"sensitivity":{"from":"secret","to":"top_secret"}',
    );
    expect(lineFor(all, week)).toContain('"granularity":{"from":"all","to":"week"}');
    expect(lineFor(sliding(2), sliding(4))).toContain('"sliding_weeks":{"from":2,"to":4}');
    expect(
      lineFor({ ...week, min_bucket_size: 10 }, { ...week, min_bucket_size: 5 }),
    ).toContain('"min_bucket_size":{"from":10,"to":5}');
  });
});

describe("rotateAuditTokenId", () => {
  it("records allow_widen only with a non-empty widen payload", () => {
    const widen = policyWidenDiff(
      week,
      { ...week, max_sensitivity: "top_secret" },
      now,
      issuedAt,
    );
    expect(rotateAuditTokenId("a", "b", widen)).toContain('"allow_widen":true');
    expect(rotateAuditTokenId("a", "b", widen)).toContain('"widen"');
    expect(rotateAuditTokenId("a", "b", null)).toBe(
      'admin:rotate-token:{"from":"a","to":"b"}',
    );
    expect(rotateAuditTokenId("a", "b", policyWidenDiff(week, week, now, issuedAt))).toBe(
      'admin:rotate-token:{"from":"a","to":"b"}',
    );
  });
});

describe("rotate-token renewal and --allow-widen stderr", () => {
  let dir: string;
  let vault: Vault;
  let stderrChunks: string[];
  let originalWrite: typeof process.stderr.write;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-widen-"));
    vault = openVault(path.join(dir, "vault"), Buffer.from("unit-test-master"));
    stderrChunks = [];
    originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
  });

  afterEach(() => {
    process.stderr.write = originalWrite;
    vault.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("prints the structured diff before returning the new token, for each dimension", () => {
    const cases: Array<{
      previous: AggregateOnlyPolicy;
      next: AggregateOnlyPolicy;
      needle: string;
    }> = [
      {
        previous: week,
        next: { ...week, domains: ["health", "home"] },
        needle: '"domains":["home"]',
      },
      {
        previous: week,
        next: { ...week, allowed_metrics: ["heart_rate", "steps"] },
        needle: '"metrics":["steps"]',
      },
      {
        previous: week,
        next: { ...week, allowed_fields: ["value", "metric"] },
        needle: '"fields":["metric"]',
      },
      {
        previous: week,
        next: { ...week, max_sensitivity: "top_secret" },
        needle: '"sensitivity":{"from":"secret","to":"top_secret"}',
      },
      {
        previous: all,
        next: week,
        needle: '"granularity":{"from":"all","to":"week"}',
      },
      {
        previous: sliding(2),
        next: sliding(4),
        needle: '"sliding_weeks":{"from":2,"to":4}',
      },
      {
        previous: { ...week, min_bucket_size: 10 },
        next: { ...week, min_bucket_size: 5 },
        needle: '"min_bucket_size":{"from":10,"to":5}',
      },
    ];

    for (const row of cases) {
      stderrChunks = [];
      const minted = vault.tokens.mintMcp(row.previous);
      expect(() => vault.rotateMcpToken(minted.token_id, row.next)).toThrow(/refuses to widen/);
      expect(stderrChunks.join("")).toBe("");
      const rotated = vault.rotateMcpToken(minted.token_id, row.next, true);
      const printed = stderrChunks.join("");
      expect(printed.startsWith("rotate-token widen: ")).toBe(true);
      expect(printed).toContain(row.needle);
      expect(rotated.token.startsWith("tnc_")).toBe(true);
      expect(printed.includes(rotated.token)).toBe(false);
    }
  });

  it("rotates an expired token within origin duration and refuses growth across a chain", () => {
    const t0 = new Date("2024-01-01T00:00:00.000Z");
    // Mint under a controlled issued_at by inserting via rotate after a faketime-like mint:
    // mint now, then manually we use rotate with expires relative to stored issued_at.
    const minted = vault.tokens.mintMcp({
      ...all,
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    // Force expiry by rotating isn't needed — call rotateMcp with a past expires via policy
    // after waiting isn't stable. Instead: mint with short TTL then sleep is flaky.
    // Use the storage layer via a second vault open after patching? Simpler: mint expired
    // by using rotate from a token whose expires_at is already past relative to issued_at
    // by minting with expires in the past.
    const past = vault.tokens.mintMcp({
      ...all,
      expires_at: "2000-01-01T01:00:00.000Z",
    });
    // issued_at is ~now, expires in 2000 → negative duration → max expires = now.
    // Renew with expires = now + 1ms must widen.
    expect(() =>
      vault.rotateMcpToken(past.token_id, {
        ...all,
        expires_at: new Date(Date.now() + 1000).toISOString(),
      }),
    ).toThrow(/refuses to widen/);
    // Renew with expires <= now is allowed (immediately expired successor).
    const renewed = vault.rotateMcpToken(past.token_id, {
      ...all,
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    expect(renewed.token_id).not.toBe(past.token_id);
    void t0;
    void minted;

    // Chain of three equal-duration renewals: duration must not grow.
    let current = vault.tokens.mintMcp({
      ...all,
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    for (let i = 0; i < 3; i++) {
      const nextExpires = new Date(Date.now() + 60 * 60 * 1000 - 5_000).toISOString();
      current = vault.rotateMcpToken(current.token_id, { ...all, expires_at: nextExpires });
    }
    expect(() =>
      vault.rotateMcpToken(current.token_id, {
        ...all,
        expires_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      }),
    ).toThrow(/refuses to widen/);
  });

  it("refuses a revoked token even when expired renewals are allowed", () => {
    const minted = vault.tokens.mintMcp({
      ...all,
      expires_at: "2000-01-01T00:00:00.000Z",
    });
    vault.tokens.revoke(minted.token_id);
    expect(() =>
      vault.rotateMcpToken(minted.token_id, {
        ...all,
        expires_at: new Date(Date.now() - 1000).toISOString(),
      }),
    ).toThrow(/revoked/);
  });
});
