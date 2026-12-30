/** Fixture double for Apple Health import (closed map, rejects DTD). */
import { readFileSync } from "node:fs";
import path from "node:path";
import { normalizeInstant, type Domain, type IngestEvent } from "../../../lib/contract.js";
import { appendAudit } from "./audit-log.js";
import { readDomain, writeDomain, type VaultPaths } from "./persist.js";

export const APPLE_HEALTH_AUDIT_TOKEN_ID = "admin:import-apple-health";

const FLOOR: Record<Domain, IngestEvent["sensitivity"]> = {
  health: "secret",
  finance: "top_secret",
  home: "internal",
  docs: "internal",
};

const MAP: Record<
  string,
  { metric: string; toCanonical: (v: number, u: string) => number | undefined }
> = {
  HKQuantityTypeIdentifierHeartRate: {
    metric: "heart_rate",
    toCanonical: (v, u) => (u === "count/min" ? v : undefined),
  },
  HKQuantityTypeIdentifierRestingHeartRate: {
    metric: "resting_heart_rate",
    toCanonical: (v, u) => (u === "count/min" ? v : undefined),
  },
  HKQuantityTypeIdentifierStepCount: {
    metric: "steps",
    toCanonical: (v, u) => (u === "count" ? v : undefined),
  },
  HKQuantityTypeIdentifierBodyMass: {
    metric: "body_mass",
    toCanonical: (v, u) => {
      if (u === "kg") return v;
      if (u === "g") return v / 1000;
      if (u === "lb") return v * 0.45359237;
      return undefined;
    },
  },
  HKQuantityTypeIdentifierHeartRateVariabilitySDNN: {
    metric: "hrv_sdnn",
    toCanonical: (v, u) => (u === "ms" ? v : undefined),
  },
};

const APPLE_DATE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-])(\d{2})(\d{2})$/;

function parseAppleDate(value: string): string | undefined {
  const m = APPLE_DATE.exec(value);
  if (!m) return undefined;
  return normalizeInstant(`${m[1]}T${m[2]}${m[3]}${m[4]}:${m[5]}`);
}

function attr(tag: string, name: string): string | undefined {
  const re = new RegExp(`${name}="([^"]*)"`);
  const m = re.exec(tag);
  return m?.[1];
}

function isoWeek(ms: number): string {
  const d = new Date(ms);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

export function importAppleHealth(
  vp: VaultPaths,
  source: string,
  file: string,
  mutations: { skipPersistAppleHealth?: boolean } = {},
): {
  read: number;
  imported: number;
  duplicates: number;
  ignored_by_type: Record<string, number>;
  rejected_by_reason: Record<string, number>;
  excluded_frozen: number;
} {
  const deny = (msg: string): never => {
    appendAudit(vp, "deny", APPLE_HEALTH_AUDIT_TOKEN_ID);
    throw new Error(msg);
  };
  const ext = path.extname(file).toLowerCase();
  if (ext !== ".xml" && ext !== ".zip") deny("file must be .xml or .zip");
  if (ext === ".zip") deny("fixture zip import not implemented");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return deny("cannot read file");
  }
  if (/<!DOCTYPE/i.test(text) || /<!ENTITY/i.test(text)) {
    return deny("DTD and external entities are forbidden");
  }

  const ignored_by_type: Record<string, number> = {};
  const rejected_by_reason: Record<string, number> = {};
  const bump = (map: Record<string, number>, key: string) => {
    map[key] = (map[key] ?? 0) + 1;
  };
  const domain: Domain = "health";
  const sensitivity = FLOOR[domain];
  const store = readDomain(vp, domain);
  let read = 0;
  let imported = 0;
  let duplicates = 0;
  let excluded_frozen = 0;
  const recordRe = /<Record\b[^>]*\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = recordRe.exec(text)) !== null) {
    read += 1;
    const tag = match[0];
    const type = attr(tag, "type");
    if (!type) {
      bump(rejected_by_reason, "missing_type");
      continue;
    }
    const mapped = MAP[type];
    if (!mapped) {
      bump(ignored_by_type, type);
      continue;
    }
    const start = attr(tag, "startDate");
    const occurred_at = start ? parseAppleDate(start) : undefined;
    if (!occurred_at) {
      bump(rejected_by_reason, "invalid_date");
      continue;
    }
    const unit = attr(tag, "unit") ?? "";
    const raw = attr(tag, "value");
    const num = raw === undefined ? NaN : Number(raw);
    if (!Number.isFinite(num)) {
      bump(rejected_by_reason, "non_finite_value");
      continue;
    }
    const value = mapped.toCanonical(num, unit);
    if (value === undefined) {
      bump(ignored_by_type, type);
      continue;
    }
    if (mutations.skipPersistAppleHealth) {
      imported += 1;
      continue;
    }
    const id = `csv:${JSON.stringify([source, mapped.metric, occurred_at])}`;
    const known = store.events.find((e) => e.id === id);
    if (known) {
      if (known.metrics?.[mapped.metric] !== value || known.sensitivity !== sensitivity) {
        deny("conflicting value for an existing point");
      }
      duplicates += 1;
      continue;
    }
    store.events.push({
      id,
      domain,
      source,
      sensitivity,
      occurred_at,
      metrics: { [mapped.metric]: value },
    });
    imported += 1;
    const week = isoWeek(Date.parse(occurred_at));
    if (store.frozenWeeks.some((f) => f.metric === mapped.metric && f.week === week)) {
      excluded_frozen += 1;
    }
  }
  appendAudit(vp, "allow", APPLE_HEALTH_AUDIT_TOKEN_ID);
  if (!mutations.skipPersistAppleHealth) writeDomain(vp, domain, store);
  return {
    read,
    imported,
    duplicates,
    ignored_by_type,
    rejected_by_reason,
    excluded_frozen,
  };
}
