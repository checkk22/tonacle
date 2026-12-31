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
import {
  isReservedAppleHealthSource,
  normalizeSourceName,
} from "./source.js";
import type { FrozenWeekRow, StoredEvent } from "./types.js";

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

function freezeKey(
  metric: string,
  week: string,
  max_sensitivity: string,
  min_bucket_size: number,
  not_before: string,
): string {
  return JSON.stringify([metric, week, max_sensitivity, min_bucket_size, not_before]);
}

export function weekSeries(
  events: StoredEvent[],
  metric: string,
  floor: number,
  policy: {
    max_sensitivity: string;
    min_bucket_size: number;
    not_before: string;
  },
  frozen: FrozenWeekRow[],
  onFreeze: (row: FrozenWeekRow) => void,
): AggregatePayload[] {
  // Real Date (or libfaketime via LD_PRELOAD). Fixtures never read TONACLE_TEST_NOW here.
  const current = isoWeek(Date.now());
  const weeks = new Map<string, number[]>();
  const notBefore = normalizeInstant(policy.not_before) ?? policy.not_before;
  for (const e of events) {
    const value = e.metrics?.[metric];
    if (value === undefined) continue;
    const instant = normalizeInstant(e.occurred_at);
    if (instant === undefined || instant < notBefore) continue;
    const week = isoWeek(Date.parse(instant));
    if (week < current) weeks.set(week, [...(weeks.get(week) ?? []), value]);
  }
  const byKey = new Map(
    frozen.map((row) => [
      freezeKey(row.metric, row.week, row.max_sensitivity, row.min_bucket_size, row.not_before),
      row,
    ]),
  );
  return [...weeks.keys()]
    .sort()
    .flatMap((bucket) => {
      const key = freezeKey(
        metric,
        bucket,
        policy.max_sensitivity,
        policy.min_bucket_size,
        notBefore,
      );
      const existing = byKey.get(key);
      if (existing) {
        return Number.isFinite(existing.avg)
          ? [{ count: existing.count, avg: existing.avg, bucket }]
          : [];
      }
      const values = weeks.get(bucket) ?? [];
      if (!(publishedPointCount(values.length, floor) > 0)) return [];
      const count = values.length;
      const avg = values.reduce((a, b) => a + b, 0) / count;
      if (!Number.isFinite(avg)) return [];
      onFreeze({
        metric,
        week: bucket,
        max_sensitivity: policy.max_sensitivity,
        min_bucket_size: policy.min_bucket_size,
        not_before: notBefore,
        count,
        avg,
        frozen_at: new Date().toISOString(),
      });
      return [{ count, avg, bucket }];
    })
    .slice(-MAX_WEEK_BUCKETS);
}

export function importCsv(vp: VaultPaths, domain: Domain, source: string, requested: string, file: string) {
  const reject = (line: number, reason: string): never => {
    appendAudit(vp, "deny", IMPORT_AUDIT_TOKEN_ID);
    throw new Error(`line ${line}: ${reason}`);
  };
  const canonical = normalizeSourceName(source);
  if (canonical === undefined) {
    appendAudit(vp, "deny", IMPORT_AUDIT_TOKEN_ID);
    throw new Error("invalid --source");
  }
  if (
    isReservedAppleHealthSource(canonical) &&
    vp.mutations.acceptReservedAppleHealthSource !== true
  ) {
    appendAudit(vp, "deny", IMPORT_AUDIT_TOKEN_ID);
    throw new Error('source "apple-health" is reserved');
  }
  source = canonical;
  const floor = FLOOR[domain];
  const sensitivity = (RANK.indexOf(requested) > RANK.indexOf(floor) ? requested : floor) as IngestEvent["sensitivity"];
  const store = readDomain(vp, domain);
  const counts = { imported: 0, skipped: 0, excluded_frozen: 0 };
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
    const week = isoWeek(Date.parse(occurred_at));
    if (store.frozenWeeks.some((row) => row.metric === metric && row.week === week)) {
      counts.excluded_frozen += 1;
    }
  });
  appendAudit(vp, "allow", IMPORT_AUDIT_TOKEN_ID);
  writeDomain(vp, domain, store);
  return counts;
}
