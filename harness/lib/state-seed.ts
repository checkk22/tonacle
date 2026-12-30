/**
 * Seed closed-week state samples into an initialized vault data dir.
 * Product path: records + state_points. Fixture path: events JSON table.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DATA_FILES, TEST_MASTER_PASSPHRASE } from "./contract.js";
import { deriveDomainKey } from "./crypto-probe.js";
import { openSqlCipher } from "./sqlcipher.js";

export type SeedStatePoint = {
  readonly ts: string;
  readonly value: string;
  readonly sensitivity: string;
};

export function seedHomeStatePoints(opts: {
  dataDir: string;
  masterKeyFile: string;
  state: string;
  source: string;
  points: readonly SeedStatePoint[];
}): void {
  const master = readFileSync(opts.masterKeyFile, "utf8").trim() || TEST_MASTER_PASSPHRASE;
  const key = deriveDomainKey(master, "home");
  const file = path.join(opts.dataDir, DATA_FILES.home);
  const db = openSqlCipher(file, key);
  const hasEvents =
    db.prepare(`SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='events'`).get() !==
    undefined;
  if (hasEvents) {
    const ins = db.prepare(`INSERT INTO events(id, json) VALUES (?, ?)`);
    const tx = db.transaction(() => {
      for (const point of opts.points) {
        const id = `seed-${randomUUID()}`;
        ins.run(
          id,
          JSON.stringify({
            id,
            domain: "home",
            source: opts.source,
            sensitivity: point.sensitivity,
            occurred_at: point.ts,
            states: { [opts.state]: point.value },
          }),
        );
      }
    });
    tx();
    db.close();
    return;
  }
  const insertRecord = db.prepare(
    `INSERT INTO records (id, kind, sensitivity, source, occurred_at, payload_json, created_at, tombstoned_at)
     VALUES (@id, 'state', @sensitivity, @source, @occurred_at, @payload_json, @created_at, NULL)`,
  );
  const insertPoint = db.prepare(
    `INSERT INTO state_points (record_id, state, value, ts) VALUES (@record_id, @state, @value, @ts)`,
  );
  const insertSeries = db.prepare(`INSERT OR IGNORE INTO state_series (name) VALUES (?)`);
  const insertKey = db.prepare(
    `INSERT INTO import_keys (source, metric, occurred_at, record_id) VALUES (?, ?, ?, ?)`,
  );
  const created_at = new Date().toISOString();
  const tx = db.transaction(() => {
    insertSeries.run(opts.state);
    for (const point of opts.points) {
      const id = randomUUID();
      insertRecord.run({
        id,
        sensitivity: point.sensitivity,
        source: opts.source,
        occurred_at: point.ts,
        payload_json: JSON.stringify({
          metric: opts.state,
          value: point.value,
          ts: point.ts,
        }),
        created_at,
      });
      insertPoint.run({
        record_id: id,
        state: opts.state,
        value: point.value,
        ts: point.ts,
      });
      insertKey.run(opts.source, opts.state, point.ts, id);
    }
  });
  tx();
  db.close();
}
