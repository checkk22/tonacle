import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isoWeekUtc, MAX_WEEK_BUCKETS } from "../../src/contracts/aggregate.js";
import { IngestEventSchema } from "../../src/contracts/records.js";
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
const NOT_BEFORE = "1969-12-29T00:00:00.000Z";
const weekPolicy = {
  domains: ["health"],
  kinds: ["metric"],
  allowed_fields: ["value"],
  mode: "aggregate_only" as const,
  min_bucket_size: 5,
  max_sensitivity: "secret" as const,
  granularity: "week" as const,
  expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  allowed_metrics: ["m"],
  not_before: "1969-12-29T00:00:00Z",
};
const stored = () =>
  vault.store.metricStats(vault.store.handle("health"), "m", ["secret"], NOT_BEFORE).count;

describe("CSV import", () => {
  it("accepts only real instants with a timezone", () => {
    expect(normalizeInstant("2024-03-01T00:30:00.5+01:00")).toBe("2024-02-29T23:30:00.500Z");
    expect(normalizeInstant("0001-01-01T00:00:00Z")).toBe("0001-01-01T00:00:00.000Z");
    expect(normalizeInstant("9999-12-31T23:59:59.999Z")).toBe("9999-12-31T23:59:59.999Z");
    for (const bad of ["2023-02-29T00:00:00Z", "2024-01-01T24:00:00Z", "2024-01-01", "2024-01-01T00:00:00", "2024-01-01T00:00:00+24:00", "0000-01-01T00:00:00+01:00", "0000-12-31T00:00:00Z"]) {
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
    expect(load(row + row)).toEqual({ imported: 1, skipped: 1, excluded_frozen: 0 });
  });

  it("stores nothing when the audit write fails", () => {
    vault.audit.appendNow = () => {
      throw new Error("audit down");
    };
    expect(() => load("2024-01-01T00:00:00Z,m,1\n")).toThrow();
    expect(stored()).toBe(0);
  });

  it("treats an effective-sensitivity mismatch as a conflict", () => {
    const row = "2024-01-01T00:00:00Z,m,1\n";
    const file = path.join(dir, "sens.csv");
    writeFileSync(file, HEADER + row);
    expect(
      vault.importCsv({ domain: "health", source: "s", sensitivity: "secret", file }),
    ).toEqual({ imported: 1, skipped: 0, excluded_frozen: 0 });
    expect(() =>
      vault.importCsv({ domain: "health", source: "s", sensitivity: "top_secret", file }),
    ).toThrow(/^line 2: conflicting/);
    expect(stored()).toBe(1);
    expect(
      vault.store.metricStats(vault.store.handle("health"), "m", ["secret"], NOT_BEFORE).count,
    ).toBe(1);
    expect(
      vault.store.metricStats(vault.store.handle("health"), "m", ["top_secret"], NOT_BEFORE).count,
    ).toBe(0);
  });
});

describe("ingest occurred_at", () => {
  it("rejects non-strict instants and stores UTC", async () => {
    const { token } = vault.tokens.mintIngest("health", "s", "2099-01-01T00:00:00Z");
    const base = {
      domain: "health",
      source: "s",
      sensitivity: "secret",
      metrics: { m: 1 },
    };
    for (const occurred_at of [
      "not a date",
      "2024-02-30T00:00:00Z",
      "2024-01-01T00:00:00",
    ]) {
      expect(IngestEventSchema.safeParse({ ...base, occurred_at }).success).toBe(false);
      expect(
        await vault.ingestEvent(token, JSON.stringify({ ...base, occurred_at })),
      ).toEqual({ ok: false, status: 403 });
    }
    expect(
      await vault.ingestEvent(
        token,
        JSON.stringify({ ...base, occurred_at: "2024-03-01T00:30:00+01:00" }),
      ),
    ).toEqual({ ok: true });
    const points = vault.store.listMetricPoints(vault.store.handle("health"), "m", ["secret"], NOT_BEFORE);
    expect(points).toEqual([{ value: 1, ts: "2024-02-29T23:30:00.000Z" }]);
  });

  it("rejects metric names outside METRIC_NAME_RE", async () => {
    const { token } = vault.tokens.mintIngest("health", "s", "2099-01-01T00:00:00Z");
    const base = {
      domain: "health",
      source: "s",
      sensitivity: "secret",
      occurred_at: "2024-11-04T08:00:00Z",
    };
    for (const metrics of [
      { "a b": 1 },
      { "-leading": 1 },
      { ["x".repeat(65)]: 1 },
    ]) {
      expect(IngestEventSchema.safeParse({ ...base, metrics }).success, JSON.stringify(metrics)).toBe(
        false,
      );
      expect(await vault.ingestEvent(token, JSON.stringify({ ...base, metrics }))).toEqual({
        ok: false,
        status: 403,
      });
    }
    expect(
      await vault.ingestEvent(
        token,
        JSON.stringify({ ...base, metrics: { heart_rate: 72 } }),
      ),
    ).toEqual({ ok: true });
  });
});

describe("import excluded_frozen", () => {
  it("counts newly stored points whose week is already frozen", async () => {
    const rows = [4, 5, 6, 7, 8, 9, 10]
      .map((d, i) => `2024-11-${String(d).padStart(2, "0")}T08:00:00Z,m,${(i + 1) * 10}\n`)
      .join("");
    expect(load(rows)).toEqual({ imported: 7, skipped: 0, excluded_frozen: 0 });
    const { token } = vault.tokens.mintMcp(weekPolicy);
    const requestId = freshRequestId();
    const verified = await vault.tokens.verifyMcpToken(token, new Date(), requestId);
    if (!verified) throw new Error("expected token");
    const first = await vault.aggregate.aggregate({
      requestId,
      verified,
      db: vault.store.handle("health"),
      metric: "m",
      min_bucket_size: 5,
    });
    expect(first).toEqual([{ count: 7, avg: 40, bucket: "2024-W45" }]);
    expect(load("2024-11-04T07:00:00Z,m,999\n")).toEqual({
      imported: 1,
      skipped: 0,
      excluded_frozen: 1,
    });
    const again = await vault.aggregate.aggregate({
      requestId,
      verified,
      db: vault.store.handle("health"),
      metric: "m",
      min_bucket_size: 5,
    });
    expect(again).toEqual([{ count: 7, avg: 40, bucket: "2024-W45" }]);
  });

  it("freezeWeek returns the stored row, not a later local computation", async () => {
    const rows = [4, 5, 6, 7, 8]
      .map((d) => `2024-11-${String(d).padStart(2, "0")}T08:00:00Z,m,10\n`)
      .join("");
    load(rows);
    const db = vault.store.handle("health");
    const key = {
      metric: "m",
      week: "2024-W45",
      max_sensitivity: "secret",
      min_bucket_size: 5,
      not_before: "1969-12-29T00:00:00.000Z",
    };
    expect(
      vault.store.freezeWeek(db, {
        ...key,
        count: 5,
        avg: 10,
        frozen_at: "2024-12-01T00:00:00.000Z",
      }),
    ).toEqual({ count: 5, avg: 10 });
    expect(
      vault.store.freezeWeek(db, {
        ...key,
        count: 6,
        avg: 25,
        frozen_at: "2024-12-02T00:00:00.000Z",
      }),
    ).toEqual({ count: 5, avg: 10 });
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
    const { token } = vault.tokens.mintMcp(weekPolicy);
    const requestId = freshRequestId();
    const verified = await vault.tokens.verifyMcpToken(token, new Date(), requestId);
    if (!verified) throw new Error("expected token");
    const out = await vault.aggregate.aggregate({ requestId, verified, db: vault.store.handle("health"), metric: "m", min_bucket_size: 5 });
    expect(out).toHaveLength(MAX_WEEK_BUCKETS);
    expect(Array.isArray(out) && out[0]?.bucket).toBe("2020-W10");
  });

  it("omits only a week whose average is non-finite", async () => {
    const overflow = Array.from(
      { length: 5 },
      (_, i) => `2024-01-01T0${i}:00:00Z,m,${Number.MAX_VALUE}\n`,
    ).join("");
    const ok = Array.from(
      { length: 5 },
      (_, i) => `2024-01-08T0${i}:00:00Z,m,10\n`,
    ).join("");
    load(overflow + ok);
    const { token } = vault.tokens.mintMcp(weekPolicy);
    const requestId = freshRequestId();
    const verified = await vault.tokens.verifyMcpToken(token, new Date(), requestId);
    if (!verified) throw new Error("expected token");
    const out = await vault.aggregate.aggregate({
      requestId,
      verified,
      db: vault.store.handle("health"),
      metric: "m",
      min_bucket_size: 5,
    });
    expect(out).toEqual([{ count: 5, avg: 10, bucket: "2024-W02" }]);

    const onlyOverflow = path.join(dir, "overflow-only.csv");
    writeFileSync(onlyOverflow, HEADER + overflow);
    const alone = openVault(path.join(dir, "overflow-vault"), Buffer.from("unit-test-master"));
    alone.importCsv({
      domain: "health",
      source: "s",
      sensitivity: "secret",
      file: onlyOverflow,
    });
    const { token: t2 } = alone.tokens.mintMcp(weekPolicy);
    const rid2 = freshRequestId();
    const v2 = await alone.tokens.verifyMcpToken(t2, new Date(), rid2);
    if (!v2) throw new Error("expected token");
    expect(
      await alone.aggregate.aggregate({
        requestId: rid2,
        verified: v2,
        db: alone.store.handle("health"),
        metric: "m",
        min_bucket_size: 5,
      }),
    ).toBeNull();
    alone.close();
  });
});
