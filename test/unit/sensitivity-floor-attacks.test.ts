import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applySensitivityFloor,
  SENSITIVITY_FLOOR,
} from "../../src/contracts/sensitivity.js";
import { applyDomainMigration } from "../../src/storage/migrate.js";
import {
  deriveDomainKey,
  openSqlCipher,
} from "../../src/storage/sqlcipher.js";

const MASTER = "test-master-passphrase-NOT-FOR-PRODUCTION";

describe("sensitivity floor", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("applySensitivityFloor raises below-floor events", () => {
    const floored = applySensitivityFloor("health", "metric", "public");
    expect(floored.value).toBe(SENSITIVITY_FLOOR.health.metric);
  });

  it("SQL trigger rejects UPDATE that lowers sensitivity", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-sens-"));
    const file = path.join(dir, "health.db");
    const db = openSqlCipher(file, deriveDomainKey(MASTER, "health"));
    applyDomainMigration(db);
    db.insertRecord({
      id: "r1",
      kind: "metric",
      sensitivity: "secret",
      source: "source-x",
      occurred_at: new Date().toISOString(),
      payload_json: "{}",
      created_at: new Date().toISOString(),
      tombstoned_at: null,
    });
    expect(() => db.tryUpdateRecordSensitivity("r1", "public")).toThrow(
      /sensitivity cannot be lowered|ABORT/i,
    );
    db.close();
  });

  it("INSERT OR REPLACE on records is rejected", () => {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-rec-repl-"));
    const file = path.join(dir, "health.db");
    const db = openSqlCipher(file, deriveDomainKey(MASTER, "health"));
    applyDomainMigration(db);
    const row = {
      id: "r1",
      kind: "metric",
      sensitivity: "secret",
      source: "source-x",
      occurred_at: new Date().toISOString(),
      payload_json: "{}",
      created_at: new Date().toISOString(),
      tombstoned_at: null,
    };
    db.insertRecord(row);
    expect(() =>
      db.tryInsertOrReplaceRecord({ ...row, sensitivity: "public" }),
    ).toThrow(/replace forbidden|tombstones|ABORT/i);
    db.close();
  });
});
