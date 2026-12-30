import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  INGEST_CONFLICT_LIMIT,
  ingestConflictAuditId,
  ingestConflictRateLimitedAuditId,
} from "../../src/contracts/ingest.js";
import { resetIngestConflictLimitsForTests } from "../../src/vault/ingest-conflict-limit.js";
import { startServer } from "../../src/vault/http.js";
import { openVault, type Vault } from "../../src/vault/vault.js";

const MASTER = Buffer.from("unit-test-master-conflict");

let dir: string;
let vault: Vault;

beforeEach(() => {
  resetIngestConflictLimitsForTests();
  dir = mkdtempSync(path.join(tmpdir(), "tonacle-ingest-conflict-"));
  vault = openVault(path.join(dir, "vault"), MASTER);
});
afterEach(() => {
  vault.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("/ingest CONFLICT 409 + rate limit", () => {
  it("returns 409 body without the stored value and audits reason conflict", async () => {
    const minted = vault.tokens.mintIngest("health", "watch");
    expect(
      await vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2026-02-01T00:00:00.000Z",
          metrics: { heart_rate: 70 },
        }),
      ),
    ).toEqual({ ok: true });

    const conflict = await vault.ingestEvent(
      minted.token,
      JSON.stringify({
        domain: "health",
        source: "watch",
        sensitivity: "secret",
        occurred_at: "2026-02-01T00:00:00.000Z",
        metrics: { heart_rate: 71 },
      }),
    );
    expect(conflict).toEqual({
      ok: false,
      status: 409,
      index: 0,
      metric: "heart_rate",
    });
    expect(JSON.stringify(conflict)).not.toMatch(/70|71/);

    const server = await startServer(vault, "127.0.0.1", 0);
    try {
      const res = await fetch(`${server.baseUrl}/ingest`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${minted.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2026-02-01T00:00:00.000Z",
          metrics: { heart_rate: 72 },
        }),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["error", "index", "metric"]);
      expect(body).toEqual({ error: "CONFLICT", index: 0, metric: "heart_rate" });
      expect(JSON.stringify(body)).not.toMatch(/\b70\b|\b71\b|\b72\b/);
    } finally {
      await server.close();
    }

    const chain = vault.audit.verify();
    expect(chain.ok).toBe(true);
    if (!chain.ok) return;
    expect(
      chain.entries.some(
        (e) => e.decision === "deny" && e.token_id === ingestConflictAuditId(minted.token_id),
      ),
    ).toBe(true);
  });

  it("does not conflict when the same metric/time belongs to another source", async () => {
    const a = vault.tokens.mintIngest("health", "source-a");
    const b = vault.tokens.mintIngest("health", "source-b");
    expect(
      await vault.ingestEvent(
        a.token,
        JSON.stringify({
          domain: "health",
          source: "source-a",
          sensitivity: "secret",
          occurred_at: "2026-02-02T00:00:00.000Z",
          metrics: { heart_rate: 88 },
        }),
      ),
    ).toEqual({ ok: true });

    expect(
      await vault.ingestEvent(
        b.token,
        JSON.stringify({
          domain: "health",
          source: "source-b",
          sensitivity: "secret",
          occurred_at: "2026-02-02T00:00:00.000Z",
          metrics: { heart_rate: 99 },
        }),
      ),
    ).toEqual({ ok: true });

    expect(
      await vault.ingestEvent(
        b.token,
        JSON.stringify({
          domain: "health",
          source: "source-b",
          sensitivity: "secret",
          occurred_at: "2026-02-02T00:00:01.000Z",
          metrics: { heart_rate: 99 },
        }),
      ),
    ).toEqual({ ok: true });
  });

  it("shares the conflict budget across tokens of the same source", async () => {
    const first = vault.tokens.mintIngest("health", "watch");
    const second = vault.tokens.mintIngest("health", "watch");
    expect(
      await vault.ingestEvent(
        first.token,
        JSON.stringify({
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2026-02-03T00:00:00.000Z",
          metrics: { heart_rate: 60 },
        }),
      ),
    ).toEqual({ ok: true });

    for (let i = 0; i < INGEST_CONFLICT_LIMIT; i++) {
      expect(
        await vault.ingestEvent(
          first.token,
          JSON.stringify({
            domain: "health",
            source: "watch",
            sensitivity: "secret",
            occurred_at: "2026-02-03T00:00:00.000Z",
            metrics: { heart_rate: 61 + i },
          }),
        ),
      ).toEqual({ ok: false, status: 409, index: 0, metric: "heart_rate" });
    }

    expect(
      await vault.ingestEvent(
        first.token,
        JSON.stringify({
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2026-02-03T00:00:00.000Z",
          metrics: { heart_rate: 999 },
        }),
      ),
    ).toEqual(expect.objectContaining({ ok: false, status: 429 }));

    // Second token, same source: even a clean new key is blocked.
    expect(
      await vault.ingestEvent(
        second.token,
        JSON.stringify({
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2026-02-03T00:00:09.000Z",
          metrics: { heart_rate: 1 },
        }),
      ),
    ).toEqual(expect.objectContaining({ ok: false, status: 429 }));
  });

  it("counts every existing-key touch in a rejected batch (15 duplicates + conflict → 429)", async () => {
    const minted = vault.tokens.mintIngest("health", "watch");
    const seedMetrics: Record<string, number> = {};
    for (let i = 0; i < 16; i++) {
      seedMetrics[`m_${i}`] = 10 + i;
    }
    expect(
      await vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2026-02-04T00:00:00.000Z",
          metrics: seedMetrics,
        }),
      ),
    ).toEqual({ ok: true });

    const replay: Record<string, number> = {};
    for (let i = 0; i < 15; i++) {
      replay[`m_${i}`] = 10 + i; // same-value duplicates
    }
    replay["m_15"] = 999; // conflict

    const rejected = await vault.ingestEvent(
      minted.token,
      JSON.stringify({
        domain: "health",
        source: "watch",
        sensitivity: "secret",
        occurred_at: "2026-02-04T00:00:00.000Z",
        metrics: replay,
      }),
    );
    // 16 hits > limit 10 → 429 on this single rejected POST.
    expect(rejected).toEqual(expect.objectContaining({ ok: false, status: 429 }));

    const chain = vault.audit.verify();
    expect(chain.ok).toBe(true);
    if (!chain.ok) return;
    expect(
      chain.entries.filter(
        (e) =>
          e.decision === "deny" &&
          e.token_id === ingestConflictRateLimitedAuditId("health", "watch", 16),
      ),
    ).toHaveLength(1);

    // Clean batch after exceedance is still 429.
    expect(
      await vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2026-02-04T00:00:01.000Z",
          metrics: { heart_rate: 55 },
        }),
      ),
    ).toEqual(expect.objectContaining({ ok: false, status: 429 }));
  });

  it("does not count legitimate duplicate-only replays", async () => {
    const minted = vault.tokens.mintIngest("health", "watch");
    expect(
      await vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2026-02-05T00:00:00.000Z",
          metrics: { heart_rate: 60 },
        }),
      ),
    ).toEqual({ ok: true });

    for (let i = 0; i < INGEST_CONFLICT_LIMIT + 5; i++) {
      expect(
        await vault.ingestEvent(
          minted.token,
          JSON.stringify({
            domain: "health",
            source: "watch",
            sensitivity: "secret",
            occurred_at: "2026-02-05T00:00:00.000Z",
            metrics: { heart_rate: 60 },
          }),
        ),
      ).toEqual({ ok: true });
    }

    // Still under budget: a real conflict is 409, not 429.
    expect(
      await vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2026-02-05T00:00:00.000Z",
          metrics: { heart_rate: 61 },
        }),
      ),
    ).toEqual({ ok: false, status: 409, index: 0, metric: "heart_rate" });
  });

  it("does not re-audit allow on identical duplicate replays", async () => {
    const minted = vault.tokens.mintIngest("health", "watch");
    const body = JSON.stringify({
      domain: "health",
      source: "watch",
      sensitivity: "secret",
      occurred_at: "2026-02-06T00:00:00.000Z",
      metrics: { heart_rate: 60 },
    });
    expect(await vault.ingestEvent(minted.token, body)).toEqual({ ok: true });
    expect(await vault.ingestEvent(minted.token, body)).toEqual({ ok: true });
    expect(await vault.ingestEvent(minted.token, body)).toEqual({ ok: true });

    const chain = vault.audit.verify();
    expect(chain.ok).toBe(true);
    if (!chain.ok) return;
    const allows = chain.entries.filter(
      (e) => e.decision === "allow" && e.token_id === minted.token_id,
    );
    expect(allows).toHaveLength(1);
  });

  it("normalizes source before the import key and the conflict budget", async () => {
    const minted = vault.tokens.mintIngest("health", "Watch");
    expect(
      await vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: "Watch",
          sensitivity: "secret",
          occurred_at: "2026-02-07T00:00:00.000Z",
          metrics: { heart_rate: 70 },
        }),
      ),
    ).toEqual({ ok: true });

    // Same canonical key: identical replay is a skip, a different value is 409.
    expect(
      await vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2026-02-07T00:00:00.000Z",
          metrics: { heart_rate: 70 },
        }),
      ),
    ).toEqual({ ok: true });
    expect(
      await vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: "WATCH",
          sensitivity: "secret",
          occurred_at: "2026-02-07T00:00:00.000Z",
          metrics: { heart_rate: 71 },
        }),
      ),
    ).toEqual({ ok: false, status: 409, index: 0, metric: "heart_rate" });

    for (let i = 0; i < INGEST_CONFLICT_LIMIT - 1; i++) {
      expect(
        await vault.ingestEvent(
          minted.token,
          JSON.stringify({
            domain: "health",
            source: "Watch",
            sensitivity: "secret",
            occurred_at: "2026-02-07T00:00:00.000Z",
            metrics: { heart_rate: 72 + i },
          }),
        ),
      ).toEqual({ ok: false, status: 409, index: 0, metric: "heart_rate" });
    }
    expect(
      await vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2026-02-07T00:00:00.000Z",
          metrics: { heart_rate: 999 },
        }),
      ),
    ).toEqual({ ok: false, status: 429, retryAfterSec: 3600 });
  });

  it("refuses reserved lookalikes before occupying a key or spending the budget", async () => {
    expect(() => vault.tokens.mintIngest("health", "apple_health")).toThrow(/reserved/);
    expect(() => vault.tokens.mintIngest("health", "apple.health")).toThrow(/reserved/);
    expect(() => vault.tokens.mintIngest("health", "applehealth")).toThrow(/reserved/);
    const minted = vault.tokens.mintIngest("health", "watch");
    for (const source of ["apple-health", "apple_health", "Apple.Health", "applehealth"]) {
      expect(
        await vault.ingestEvent(
          minted.token,
          JSON.stringify({
            domain: "health",
            source,
            sensitivity: "secret",
            occurred_at: "2026-02-08T00:00:00.000Z",
            metrics: { heart_rate: 70 },
          }),
        ),
      ).toEqual({ ok: false, status: 403 });
    }
    expect(
      await vault.ingestEvent(
        minted.token,
        JSON.stringify({
          domain: "health",
          source: "watch",
          sensitivity: "secret",
          occurred_at: "2026-02-08T00:00:00.000Z",
          metrics: { heart_rate: 70 },
        }),
      ),
    ).toEqual({ ok: true });
  });
});
