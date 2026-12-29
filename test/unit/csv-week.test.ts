import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isoWeekUtc, MAX_WEEK_BUCKETS } from "../../src/contracts/aggregate.js";
import { normalizeInstant } from "../../src/contracts/time.js";
import { MAX_CSV_BYTES, MAX_CSV_ROWS, parseMetricCsv } from "../../src/vault/csv-import.js";
import { freshRequestId, openVault, type Vault } from "../../src/vault/vault.js";

const HEADER = "occurred_at,metric,value\n";
let dir: string;
let vault: Vault;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "tonacle-csv-"));
  vault = openVault(path.join(dir, "vault"), Buffer.from("unit-test-master"));
});
afterEach(() => {
  vault.close();
  rmSync(dir, { recursive: true, force: true });
});

function load(body: string) {
  const file = path.join(dir, "in.csv");
  writeFileSync(file, HEADER + body);
  return vault.importCsv({ domain: "health", source: "s", sensitivity: "secret", file });
}
const stored = () => vault.store.metricStats(vault.store.handle("health"), "m", ["secret"]).count;

describe("CSV import", () => {
  it("accepts only real instants with a timezone", () => {
    expect(normalizeInstant("2024-03-01T00:30:00.5+01:00")).toBe("2024-02-29T23:30:00.500Z");
    for (const bad of ["2023-02-29T00:00:00Z", "2024-01-01T24:00:00Z", "2024-01-01", "2024-01-01T00:00:00", "2024-01-01T00:00:00+24:00", "0000-01-01T00:00:00+01:00"]) {
      expect(normalizeInstant(bad), bad).toBeUndefined();
    }
  });

  it("rejects malformed rows and oversized input", () => {
    for (const v of ["", "NaN", "Infinity", "0x10", " 1", "1e999"]) {
      expect(() => parseMetricCsv(`${HEADER}2024-01-01T00:00:00Z,m,${v}\n`)).toThrow("line 2: value must be a finite number");
    }
    expect(() => parseMetricCsv("metric,occurred_at,value\n")).toThrow(/^line 1:/);
    expect(() => parseMetricCsv(HEADER + "2024-01-01T00:00:00Z,m,1\n".repeat(MAX_CSV_ROWS + 1))).toThrow(/too many rows/);
    expect(() => load("x".repeat(MAX_CSV_BYTES))).toThrow("file too large");
    expect(parseMetricCsv(readFileSync("examples/heart-rate-weeks.csv", "utf8")).length).toBeGreaterThan(0);
  });

  it("counts duplicates inside one file and rolls back on conflict", () => {
    const row = "2024-01-01T00:00:00Z,m,1\n";
    expect(() => load(row + "2024-01-01T00:00:00Z,m,2\n")).toThrow(/^line 3: conflicting/);
    expect(stored()).toBe(0);
    expect(load(row + row)).toEqual({ imported: 1, skipped: 1 });
  });

  it("stores nothing when the audit write fails", () => {
    vault.audit.appendNow = () => {
      throw new Error("audit down");
    };
    expect(() => load("2024-01-01T00:00:00Z,m,1\n")).toThrow();
    expect(stored()).toBe(0);
  });
});

describe("week aggregates", () => {
  it("labels ISO weeks across year boundaries", () => {
    expect(isoWeekUtc(new Date("2021-01-03T23:59:59Z"))).toBe("2020-W53");
    expect(isoWeekUtc(new Date("2024-12-30T00:00:00Z"))).toBe("2025-W01");
  });

  it("keeps the most recent weeks within the cap", async () => {
    const start = Date.parse("2020-01-06T00:00:00Z");
    const rows = Array.from({ length: 60 * 5 }, (_, i) => {
      const t = start + Math.floor(i / 5) * 7 * 86_400_000 + (i % 5) * 1000;
      return `${new Date(t).toISOString()},m,1\n`;
    });
    load(rows.join(""));
    const { token } = vault.tokens.mintMcp({
      domains: ["health"], kinds: ["metric"], allowed_fields: ["value"], mode: "aggregate_only",
      min_bucket_size: 5, max_sensitivity: "secret", granularity: "week", expires_at: "2099-01-01T00:00:00Z",
    });
    const requestId = freshRequestId();
    const verified = await vault.tokens.verifyMcpToken(token, new Date(), requestId);
    if (!verified) throw new Error("expected token");
    const out = await vault.aggregate.aggregate({ requestId, verified, db: vault.store.handle("health"), metric: "m", min_bucket_size: 5 });
    expect(out).toHaveLength(MAX_WEEK_BUCKETS);
    expect(Array.isArray(out) && out[0]?.bucket).toBe("2020-W10");
  });
});
