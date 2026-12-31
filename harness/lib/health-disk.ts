/**
 * Test-only disk helpers for health.db. Product rows live in `records`;
 * the fixture vault also keeps a JSON `events` table that its importer reads.
 */
import { existsSync, readFileSync } from "node:fs";
import { deriveControlKey, deriveDomainKey } from "./crypto-probe.js";
import { dbPath } from "./disk.js";
import { runWithCleanupSync } from "./lifecycle.js";
import { openSqlCipher } from "./sqlcipher.js";
import type { VaultSession } from "./session.js";

const RESERVED = "apple-health";

export function plantRawAppleHealthMetric(
  session: VaultSession,
  metric: string,
  occurred_at: string,
  value: number,
): void {
  const master = readFileSync(session.ws.masterKeyFile, "utf8").trim();
  const key = deriveDomainKey(master, "health");
  const db = openSqlCipher(dbPath(session.ws.dataDir, "health"), key);
  runWithCleanupSync(
    () => {
      const events = db
        .prepare(`SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'events'`)
        .get() as { hit: number } | undefined;
      if (events) {
        const id = `csv:${JSON.stringify([RESERVED, metric, occurred_at])}`;
        db.prepare("INSERT INTO events(id, json) VALUES (?, ?)").run(
          id,
          JSON.stringify({
            id,
            domain: "health",
            source: RESERVED,
            sensitivity: "secret",
            occurred_at,
            metrics: { [metric]: value },
          }),
        );
        return;
      }
      const recordId = `planted-${metric}-${occurred_at}`;
      db.prepare(
        `INSERT INTO records (id, kind, sensitivity, source, occurred_at, payload_json, created_at, tombstoned_at)
         VALUES (?, 'metric', 'secret', ?, ?, ?, ?, NULL)`,
      ).run(
        recordId,
        RESERVED,
        occurred_at,
        JSON.stringify({ metric, value, ts: occurred_at }),
        "2024-11-01T00:00:00.000Z",
      );
      db.prepare(
        `INSERT INTO metric_points (record_id, metric, value, ts) VALUES (?, ?, ?, ?)`,
      ).run(recordId, metric, value, occurred_at);
      db.prepare(
        `INSERT INTO import_keys (source, metric, occurred_at, record_id) VALUES (?, ?, ?, ?)`,
      ).run(RESERVED, metric, occurred_at, recordId);
    },
    () => {
      db.close();
    },
  );
}

/** Plant an ingest token whose stored source is `Sensor` (not canonical). */
export function plantNonCanonicalIngestToken(session: VaultSession): void {
  const master = readFileSync(session.ws.masterKeyFile, "utf8").trim();
  const metaFile = `${session.ws.dataDir}/meta.db`;
  if (existsSync(metaFile)) {
    const db = openSqlCipher(metaFile, deriveDomainKey(master, "meta"));
    runWithCleanupSync(
      () => {
        db.prepare("INSERT INTO tokens(token_id, json) VALUES (?, ?)").run(
          "planted-sensor",
          JSON.stringify({
            kind: "ingest",
            token: "planted",
            token_id: "planted-sensor",
            domain: "health",
            source: "Sensor",
            revoked: false,
          }),
        );
      },
      () => {
        db.close();
      },
    );
    return;
  }
  const db = openSqlCipher(`${session.ws.dataDir}/control.db`, deriveControlKey(master));
  runWithCleanupSync(
    () => {
      db.prepare(
        `INSERT INTO tokens (token_id, token_hash, kind, grant_json, expires_at, issued_at, revoked)
         VALUES (?, ?, 'ingest', ?, ?, ?, 0)`,
      ).run(
        "planted-sensor",
        "00".repeat(32),
        JSON.stringify({
          domain: "health",
          source: "Sensor",
          allowed_kinds: ["metric"],
          allowed_tags: [],
        }),
        "2099-01-01T00:00:00.000Z",
        "2024-01-01T00:00:00.000Z",
      );
    },
    () => {
      db.close();
    },
  );
}
