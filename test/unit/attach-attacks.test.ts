import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyDomainMigration } from "../../src/storage/migrate.js";
import {
  deriveDomainKey,
  isSealedSqlCipherDb,
  openSqlCipher,
} from "../../src/storage/sqlcipher.js";

const MASTER = "test-master-passphrase-NOT-FOR-PRODUCTION";

describe("ATTACH attacks blocked by sealed handle (no regex)", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function openPair() {
    dir = mkdtempSync(path.join(tmpdir(), "tonacle-attach-"));
    const healthPath = path.join(dir, "health.db");
    const financePath = path.join(dir, "finance.db");
    const healthKey = deriveDomainKey(MASTER, "health");
    const financeKey = deriveDomainKey(MASTER, "finance");
    const health = openSqlCipher(healthPath, healthKey);
    const finance = openSqlCipher(financePath, financeKey);
    applyDomainMigration(health);
    applyDomainMigration(finance);
    finance.insertRecord({
      id: "fin1",
      kind: "metric",
      sensitivity: "top_secret",
      source: "bank",
      occurred_at: new Date().toISOString(),
      payload_json: JSON.stringify({ iban: "FR7630006000011234567890189" }),
      created_at: new Date().toISOString(),
      tombstoned_at: null,
    });
    finance.close();
    return { health, financePath, healthKey, financeKey };
  }

  it("returns a sealed handle without raw exec/prepare/loadExtension", () => {
    const { health } = openPair();
    expect(isSealedSqlCipherDb(health)).toBe(true);
    expect(health).not.toHaveProperty("exec");
    expect(health).not.toHaveProperty("prepare");
    expect(health).not.toHaveProperty("loadExtension");
    expect(health).not.toHaveProperty("backup");
    expect(Object.getPrototypeOf(health)).toBe(Object.prototype);
    health.close();
  });

  it("block-comment ATTACH cannot be invoked (no arbitrary SQL)", () => {
    const { health, financePath } = openPair();
    const attack = `/* c */ ATTACH DATABASE '${financePath.replace(/'/g, "''")}' AS f`;
    expect((health as { exec?: (s: string) => void }).exec).toBeUndefined();
    expect(() =>
      (
        health as unknown as { applyTrustedMigration: (s: string) => void }
      ).applyTrustedMigration(attack),
    ).toThrow(/untrusted migration/i);
    health.close();
  });

  it("line-comment ATTACH cannot be invoked", () => {
    const { health, financePath } = openPair();
    const attack = `-- c\nATTACH DATABASE '${financePath.replace(/'/g, "''")}' AS f`;
    expect(() =>
      (
        health as unknown as { applyTrustedMigration: (s: string) => void }
      ).applyTrustedMigration(attack),
    ).toThrow(/untrusted migration/i);
    health.close();
  });

  it("prepare-style ATTACH surface does not exist", () => {
    const { health } = openPair();
    expect((health as { prepare?: unknown }).prepare).toBeUndefined();
    health.close();
  });

  it("prototype.exec.call cannot reach a raw Database", () => {
    const { health, financePath } = openPair();
    const proto = Object.getPrototypeOf(health) as {
      exec?: (sql: string) => void;
    };
    expect(proto.exec).toBeUndefined();
    expect(() =>
      (
        proto as { exec: (this: unknown, sql: string) => void }
      ).exec.call(
        health,
        `ATTACH DATABASE '${financePath.replace(/'/g, "''")}' AS f`,
      ),
    ).toThrow();
    health.close();
  });

  it("mixed-case AtTaCh rejected as untrusted migration", () => {
    const { health, financePath } = openPair();
    expect(() =>
      health.applyTrustedMigration(
        `AtTaCh DATABASE '${financePath.replace(/'/g, "''")}' AS f`,
      ),
    ).toThrow(/untrusted migration/i);
    health.close();
  });

  it("VACUUM INTO is not exposed", () => {
    const { health } = openPair();
    expect(health).not.toHaveProperty("exec");
    expect(() =>
      health.applyTrustedMigration(`VACUUM INTO '${path.join(dir, "x.db")}'`),
    ).toThrow(/untrusted migration/i);
    health.close();
  });

  it("load_extension is not exposed", () => {
    const { health } = openPair();
    expect(health).not.toHaveProperty("loadExtension");
    health.close();
  });
});
