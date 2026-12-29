/** Fixture double for CSV import and week aggregates. */
import { readFileSync } from "node:fs";
import {
  IMPORT_AUDIT_TOKEN_ID,
  MAX_WEEK_BUCKETS,
  normalizeInstant,
  publishedPointCount,
  type AggregatePayload,
  type Domain,
  type IngestEvent,
} from "../../../lib/contract.js";
import { appendAudit } from "./audit-log.js";
import { readDomain, writeDomain, type VaultPaths } from "./persist.js";
import type { StoredEvent } from "./types.js";

const FLOOR: Record<Domain, IngestEvent["sensitivity"]> = {
  health: "secret",
  finance: "top_secret",
  home: "internal",
  docs: "internal",
};
const RANK = ["public", "internal", "secret", "top_secret"];

function isoWeek(ms: number): string {
  const d = new Date(ms);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

export function weekSeries(events: StoredEvent[], metric: string, floor: number): AggregatePayload[] {
  const current = isoWeek(Date.now());
  const weeks = new Map<string, number[]>();
  for (const e of events) {
    const value = e.metrics?.[metric];
    if (value === undefined) continue;
    const instant = normalizeInstant(e.occurred_at);
    if (instant === undefined) continue;
    const week = isoWeek(Date.parse(instant));
    if (week < current) weeks.set(week, [...(weeks.get(week) ?? []), value]);
  }
  return [...weeks.keys()]
    .sort()
    .flatMap((bucket) => {
      const values = weeks.get(bucket) ?? [];
      const count = publishedPointCount(values.length, floor);
      if (!(count > 0)) return [];
      const avg = values.slice(0, count).reduce((a, b) => a + b, 0) / count;
      return Number.isFinite(avg) ? [{ count, avg, bucket }] : [];
    })
    .slice(-MAX_WEEK_BUCKETS);
}

export function importCsv(vp: VaultPaths, domain: Domain, source: string, requested: string, file: string) {
  const reject = (line: number, reason: string): never => {
    appendAudit(vp, "deny", IMPORT_AUDIT_TOKEN_ID);
    throw new Error(`line ${line}: ${reason}`);
  };
  const floor = FLOOR[domain];
  const sensitivity = (RANK.indexOf(requested) > RANK.indexOf(floor) ? requested : floor) as IngestEvent["sensitivity"];
  const store = readDomain(vp, domain);
  const counts = { imported: 0, skipped: 0 };
  readFileSync(file, "utf8").trimEnd().split("\n").slice(1).forEach((raw, i) => {
    const line = i + 2;
    const cols = raw.split(",");
    if (cols.length !== 3) reject(line, "expected 3 columns");
    const [ts = "", metric = "", num = ""] = cols;
    const occurred_at =
      normalizeInstant(ts) ?? reject(line, "occurred_at must be ISO-8601 with timezone");
    const value = Number(num);
    if (!Number.isFinite(value)) reject(line, "value must be a finite number");
    const id = `csv:${JSON.stringify([source, metric, occurred_at])}`;
    const known = store.events.find((e) => e.id === id);
    if (known) {
      if (known.metrics?.[metric] !== value || known.sensitivity !== sensitivity) {
        reject(line, "conflicting value for an existing point");
      }
      counts.skipped += 1;
      return;
    }
    store.events.push({ id, domain, source, sensitivity, occurred_at, metrics: { [metric]: value } });
    counts.imported += 1;
  });
  appendAudit(vp, "allow", IMPORT_AUDIT_TOKEN_ID);
  writeDomain(vp, domain, store);
  return counts;
}
