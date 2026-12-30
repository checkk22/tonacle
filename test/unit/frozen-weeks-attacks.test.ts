import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyDomainMigration } from "../../src/storage/migrate.js";
import {
  deriveDomainKey,
  openSqlCipher,
  type FrozenWeekRow,
} from "../../src/storage/sqlcipher.js";

const MASTER = "test-master-passphrase-NOT-FOR-PRODUCTION";

const row: FrozenWeekRow = {
  metric: "heart_rate",
  week: "2024-W45",
  max_sensitivity: "secret",
  min_bucket_size: 5,
  not_before: "1969-12-29T00:00:00.000Z",
  count: 7,
  avg: 40,
  frozen_at: "2024-12-01T00:00:00.000Z",
};

describe("frozen_weeks immutability (REPLACE / UPDATE / DELETE attacks)", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function openDomain() {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-frozen-atk-"));
    const file = path.join(dir, "health.db");
    const db = openSqlCipher(file, deriveDomainKey(MASTER, "health"));
    applyDomainMigration(db);
    db.freezeWeek(row);
    return db;
  }

  it("INSERT OR REPLACE cannot overwrite a frozen snapshot", () => {
    const db = openDomain();
    expect(() =>
      db.tryInsertOrReplaceFrozenWeek({
        ...row,
        count: 5,
        avg: 0,
        frozen_at: "2099-01-01T00:00:00.000Z",
      }),
    ).toThrow(/immutable|ABORT/i);
    expect(db.getFrozenWeek(row)).toEqual({ count: 7, avg: 40 });
    db.close();
  });

  it("UPDATE cannot change a frozen snapshot", () => {
    const db = openDomain();
    expect(() => db.tryUpdateFrozenWeekAvg(row, 0)).toThrow(/immutable|ABORT/i);
    expect(db.getFrozenWeek(row)).toEqual({ count: 7, avg: 40 });
    db.close();
  });

  it("DELETE cannot remove a frozen snapshot", () => {
    const db = openDomain();
    expect(() => db.tryDeleteFrozenWeek(row)).toThrow(/immutable|ABORT/i);
    expect(db.getFrozenWeek(row)).toEqual({ count: 7, avg: 40 });
    db.close();
  });

  it("WITHOUT ROWID: INSERT OR REPLACE by rowid cannot overwrite a frozen snapshot", () => {
    const db = openDomain();
    expect(() =>
      db.tryInsertOrReplaceFrozenWeekByRowid(1, {
        ...row,
        week: "2024-W46",
        count: 5,
        avg: 0,
      }),
    ).toThrow(/no column named rowid|WITHOUT ROWID|immutable|ABORT/i);
    expect(db.getFrozenWeek(row)).toEqual({ count: 7, avg: 40 });
    expect(db.getFrozenWeek({ ...row, week: "2024-W46" })).toBeUndefined();
    db.close();
  });
});
