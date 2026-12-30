/** Fixture double for Apple Health import (closed map, iOS DTD, Map counters). */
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
  {
    metric: string;
    allowNegative: boolean;
    toCanonical: (v: number, u: string) => number | undefined;
  }
> = {
  HKQuantityTypeIdentifierHeartRate: {
    metric: "heart_rate",
    allowNegative: false,
    toCanonical: (v, u) => (u === "count/min" ? v : undefined),
  },
  HKQuantityTypeIdentifierRestingHeartRate: {
    metric: "resting_heart_rate",
    allowNegative: false,
    toCanonical: (v, u) => (u === "count/min" ? v : undefined),
  },
  HKQuantityTypeIdentifierStepCount: {
    metric: "steps",
    allowNegative: false,
    toCanonical: (v, u) => (u === "count" ? v : undefined),
  },
  HKQuantityTypeIdentifierBodyMass: {
    metric: "body_mass",
    allowNegative: false,
    toCanonical: (v, u) => {
      if (u === "kg") return v;
      if (u === "g") return v / 1000;
      if (u === "lb") return v * 0.45359237;
      return undefined;
    },
  },
  HKQuantityTypeIdentifierHeartRateVariabilitySDNN: {
    metric: "hrv_sdnn",
    allowNegative: false,
    toCanonical: (v, u) => (u === "ms" ? v : undefined),
  },
};

const APPLE_DATE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-])(\d{2})(\d{2})$/;
const STRICT_DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const MAX_ABS = 1e12;
const MAX_KEYS = 256;

function parseAppleDate(value: string): string | undefined {
  const m = APPLE_DATE.exec(value);
  if (!m) return undefined;
  const day = m[1];
  const time = m[2];
  const sign = m[3];
  const hh = m[4];
  const mm = m[5];
  if (!day || !time || !sign || !hh || !mm) return undefined;
  return normalizeInstant(`${day}T${time}${sign}${hh}:${mm}`);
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

function bumpMap(map: Map<string, number>, other: { n: number }, key: string): void {
  const cur = map.get(key);
  if (cur !== undefined) {
    map.set(key, cur + 1);
    return;
  }
  if (map.size >= MAX_KEYS) {
    other.n += 1;
    return;
  }
  map.set(key, 1);
}

function mapToObject(map: Map<string, number>, other: number): Record<string, number> {
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const [k, v] of map) out[k] = v;
  if (other > 0) out["__other__"] = other;
  return out;
}

function isAllowedDtd(text: string): boolean {
  const m = /<!DOCTYPE\s+HealthData\s*\[([\s\S]*?)\]\s*>/i.exec(text);
  if (!m) return !/<!DOCTYPE/i.test(text) && !/<!ENTITY/i.test(text);
  const subset = m[1] ?? "";
  if (/<!ENTITY/i.test(subset) || /\bSYSTEM\b/i.test(subset) || /\bPUBLIC\b/i.test(subset)) {
    return false;
  }
  if (subset.includes("%")) return false;
  return true;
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
  if (/<!ENTITY/i.test(text) || !isAllowedDtd(text)) {
    return deny("DTD and external entities are forbidden");
  }

  const ignored = new Map<string, number>();
  const rejected = new Map<string, number>();
  const ignoredOther = { n: 0 };
  const rejectedOther = { n: 0 };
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
      bumpMap(rejected, rejectedOther, "missing_type");
      continue;
    }
    const mapped = MAP[type];
    if (!mapped) {
      bumpMap(ignored, ignoredOther, type);
      continue;
    }
    const start = attr(tag, "startDate");
    const occurred_at = start ? parseAppleDate(start) : undefined;
    if (!occurred_at) {
      bumpMap(rejected, rejectedOther, "invalid_date");
      continue;
    }
    const unit = attr(tag, "unit") ?? "";
    const raw = attr(tag, "value");
    if (raw === undefined || !STRICT_DECIMAL.test(raw)) {
      bumpMap(rejected, rejectedOther, "invalid_value");
      continue;
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || Math.abs(num) > MAX_ABS) {
      bumpMap(rejected, rejectedOther, "invalid_value");
      continue;
    }
    if (!mapped.allowNegative && num < 0) {
      bumpMap(rejected, rejectedOther, "negative_value");
      continue;
    }
    const value = mapped.toCanonical(num, unit);
    if (value === undefined) {
      bumpMap(ignored, ignoredOther, type);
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
    ignored_by_type: mapToObject(ignored, ignoredOther.n),
    rejected_by_reason: mapToObject(rejected, rejectedOther.n),
    excluded_frozen,
  };
}
