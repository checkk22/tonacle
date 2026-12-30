/** Fixture double for Apple Health import (closed map, daily rollup, source dedupe). */
import { readFileSync } from "node:fs";
import path from "node:path";
import { normalizeInstant, type Domain, type IngestEvent } from "../../../lib/contract.js";
import { appendAudit } from "./audit-log.js";
import { readDomain, writeDomain, type VaultPaths } from "./persist.js";
import { RESERVED_APPLE_HEALTH_SOURCE } from "./source.js";
import type { VaultMutations } from "./types.js";

export const APPLE_HEALTH_AUDIT_TOKEN_ID = "admin:import-apple-health";

/** Closed set mirrored from product `DerivedDailyMetric`. */
const DERIVED_DAILY = new Set(["steps", "sleep_minutes", "active_energy"]);

const FLOOR: Record<Domain, IngestEvent["sensitivity"]> = {
  health: "secret",
  finance: "top_secret",
  home: "internal",
  docs: "internal",
};

type Kind = "cumulative" | "point";

const MAP: Record<
  string,
  {
    metric: string;
    kind: Kind;
    allowNegative: boolean;
    toCanonical: (v: number, u: string) => number | undefined;
  }
> = {
  HKQuantityTypeIdentifierHeartRate: {
    metric: "heart_rate",
    kind: "point",
    allowNegative: false,
    toCanonical: (v, u) => (u === "count/min" ? v : undefined),
  },
  HKQuantityTypeIdentifierRestingHeartRate: {
    metric: "resting_heart_rate",
    kind: "point",
    allowNegative: false,
    toCanonical: (v, u) => (u === "count/min" ? v : undefined),
  },
  HKQuantityTypeIdentifierStepCount: {
    metric: "steps",
    kind: "cumulative",
    allowNegative: false,
    toCanonical: (v, u) => (u === "count" ? v : undefined),
  },
  HKQuantityTypeIdentifierBodyMass: {
    metric: "body_mass",
    kind: "point",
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
    kind: "point",
    allowNegative: false,
    toCanonical: (v, u) => (u === "ms" ? v : undefined),
  },
  HKQuantityTypeIdentifierActiveEnergyBurned: {
    metric: "active_energy",
    kind: "cumulative",
    allowNegative: false,
    toCanonical: (v, u) => (u === "kcal" || u === "Cal" ? v : u === "J" ? v / 4184 : undefined),
  },
  HKQuantityTypeIdentifierVO2Max: {
    metric: "vo2_max",
    kind: "point",
    allowNegative: false,
    toCanonical: (v, u) => (u === "ml/kg*min" || u === "mL/kg·min" ? v : undefined),
  },
};

const SLEEP_ASLEEP = new Set([
  "HKCategoryValueSleepAnalysisAsleep",
  "HKCategoryValueSleepAnalysisAsleepUnspecified",
  "HKCategoryValueSleepAnalysisAsleepCore",
  "HKCategoryValueSleepAnalysisAsleepDeep",
  "HKCategoryValueSleepAnalysisAsleepREM",
]);

const APPLE_DATE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-])(\d{2})(\d{2})$/;
const STRICT_DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const MAX_ABS = 1e12;
const MAX_KEYS = 256;
const MAX_EXPORT_DATE_OFFSET_MINUTES = 14 * 60;
const EXPORT_DATE_FUTURE_SLACK_MS = 5 * 60 * 1000;

function parseApple(
  value: string,
): { utc: string; localDay: string; utcOffsetMinutes: number } | undefined {
  const m = APPLE_DATE.exec(value);
  if (!m) return undefined;
  const day = m[1];
  const time = m[2];
  const sign = m[3];
  const hh = m[4];
  const mm = m[5];
  if (!day || !time || !sign || !hh || !mm) return undefined;
  const utc = normalizeInstant(`${day}T${time}${sign}${hh}:${mm}`);
  if (!utc) return undefined;
  const utcOffsetMinutes =
    (sign === "-" ? -1 : 1) * (Number(hh) * 60 + Number(mm));
  return { utc, localDay: day, utcOffsetMinutes };
}

function formatFixtureClock(instant: Date, offsetMinutes: number): string {
  const shifted = new Date(instant.getTime() + offsetMinutes * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    ` ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}` +
    ` ${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`
  );
}

function parseExportDate(
  value: string,
): { utc: string; localDay: string; utcOffsetMinutes: number } | undefined {
  const parsed = parseApple(value);
  if (!parsed) return undefined;
  if (Math.abs(parsed.utcOffsetMinutes) > MAX_EXPORT_DATE_OFFSET_MINUTES) return undefined;
  return parsed;
}

function dayBeforeUtc(day: string): string {
  const parts = day.split("-");
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

function localDayEndUtc(localDay: string, utcOffsetMinutes: number): string {
  const parts = localDay.split("-");
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  const nextLocalMidnightUtcMs =
    Date.UTC(y, m - 1, d + 1, 0, 0, 0) - utcOffsetMinutes * 60_000;
  return new Date(nextLocalMidnightUtcMs).toISOString();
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
  if (subset.includes("%") || subset.includes("<?")) return false;
  return true;
}

type SourceKind = "watch" | "other_wearable" | "phone";

function classify(sourceName: string, device: string): SourceKind {
  if (device.length > 0) {
    const d = device.toLowerCase();
    if (d.includes("watch")) return "watch";
    if (d.includes("iphone") || d.includes("ipod")) return "phone";
  }
  const n = sourceName.toLowerCase();
  if (n.includes("watch")) return "watch";
  if (n.includes("iphone") || n.includes("ipod")) return "phone";
  return "other_wearable";
}

/** Product order: Watch → other_wearable → phone. Mutant demotes wearables under phone. */
const TIER_OK: Record<SourceKind, number> = { watch: 0, other_wearable: 1, phone: 2 };
const TIER_DEMOTE: Record<SourceKind, number> = { watch: 0, phone: 1, other_wearable: 2 };

type Sample = {
  metric: string;
  kind: Kind;
  value: number;
  occurred_at: string;
  localDay: string;
  utcOffsetMinutes: number;
  sourceName: string;
  device: string;
};

function pickWinner(group: Sample[], demoteWearables: boolean): string {
  const byName = new Map<string, Sample[]>();
  for (const s of group) {
    const list = byName.get(s.sourceName);
    if (list) list.push(s);
    else byName.set(s.sourceName, [s]);
  }
  const tierOf = demoteWearables ? TIER_DEMOTE : TIER_OK;
  let best = "";
  let bestTier = 99;
  let bestCount = -1;
  for (const [name, list] of [...byName.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const tier = tierOf[classify(name, list[0]?.device ?? "")];
    if (tier < bestTier || (tier === bestTier && list.length > bestCount)) {
      bestTier = tier;
      bestCount = list.length;
      best = name;
    }
  }
  return best;
}

export function importAppleHealth(
  vp: VaultPaths,
  file: string,
  mutations: Pick<
    VaultMutations,
    | "skipPersistAppleHealth"
    | "skipAppleHealthDedupe"
    | "rankWearablesBelowPhone"
    | "replaceAnyAppleHealthMetric"
    | "replaceWithoutDerivedOrigin"
    | "appleHealthReplaceAuditAfterCommit"
    | "ignoreExportDateTagCase"
    | "plainFutureExportDateMessage"
  > = {},
  opts: { allowOlderExport?: boolean } = {},
): {
  read: number;
  imported: number;
  duplicates: number;
  ignored_by_type: Record<string, number>;
  rejected_by_reason: Record<string, number>;
  excluded_frozen: number;
  deduped: number;
  replaced: number;
  stale_export_skipped: number;
  manual_point_kept: number;
  forced_older: number;
  partial_day_excluded: number;
  excluded_days: {
    stale_export_skipped: number;
    manual_point_kept: number;
    partial_day_excluded: number;
    excluded_frozen: number;
    forced_older: number;
  };
} {
  const source = RESERVED_APPLE_HEALTH_SOURCE;
  const allowOlder = opts.allowOlderExport === true;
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
  const exportTags = [...text.matchAll(/<\/?([A-Za-z][A-Za-z0-9]*)\b/g)];
  for (const tag of exportTags) {
    const name = tag[1];
    if (
      name !== undefined &&
      name.toLowerCase() === "exportdate" &&
      name !== "ExportDate" &&
      vp.mutations.ignoreExportDateTagCase !== true
    ) {
      return deny("ExportDate tag case is invalid");
    }
  }
  const exportMatches =
    vp.mutations.ignoreExportDateTagCase === true
      ? [...text.matchAll(/<[Ee][Xx][Pp][Oo][Rr][Tt][Dd][Aa][Tt][Ee]\b[^>]*value="([^"]+)"/g)]
      : [...text.matchAll(/<ExportDate\b[^>]*value="([^"]+)"/g)];
  if (exportMatches.length > 1) return deny("multiple ExportDate");
  const exportRaw = exportMatches[0]?.[1];
  if (exportRaw === undefined) return deny("ExportDate is required");
  const instant = parseApple(exportRaw);
  if (instant === undefined) return deny("ExportDate is required");
  const exportParsed = parseExportDate(exportRaw);
  if (exportParsed === undefined) return deny("ExportDate offset out of range");
  const now = new Date();
  if (Date.parse(exportParsed.utc) > now.getTime() + EXPORT_DATE_FUTURE_SLACK_MS) {
    if (vp.mutations.plainFutureExportDateMessage === true) {
      return deny("ExportDate is in the future");
    }
    return deny(
      `ExportDate is in the future: export ${formatFixtureClock(new Date(exportParsed.utc), exportParsed.utcOffsetMinutes)}, server ${formatFixtureClock(now, -now.getTimezoneOffset())}`,
    );
  }
  const exportAt = exportParsed.utc;
  const exportLocalDay = exportParsed.localDay;

  const samples: Sample[] = [];
  let read = 0;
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
    if (type === "HKCategoryTypeIdentifierSleepAnalysis") {
      const category = attr(tag, "value") ?? "";
      if (!SLEEP_ASLEEP.has(category)) {
        bumpMap(ignored, ignoredOther, type);
        continue;
      }
      const start = attr(tag, "startDate");
      const end = attr(tag, "endDate");
      const s = start ? parseApple(start) : undefined;
      const e = end ? parseApple(end) : undefined;
      if (!s || !e) {
        bumpMap(rejected, rejectedOther, "invalid_date");
        continue;
      }
      const minutes = (Date.parse(e.utc) - Date.parse(s.utc)) / 60_000;
      if (!Number.isFinite(minutes) || minutes < 0) {
        bumpMap(rejected, rejectedOther, "non_finite_value");
        continue;
      }
      samples.push({
        metric: "sleep_minutes",
        kind: "cumulative",
        value: minutes,
        occurred_at: s.utc,
        localDay: e.localDay,
        utcOffsetMinutes: e.utcOffsetMinutes,
        sourceName: attr(tag, "sourceName") ?? "",
        device: attr(tag, "device") ?? "",
      });
      continue;
    }
    const mapped = MAP[type];
    if (!mapped) {
      bumpMap(ignored, ignoredOther, type);
      continue;
    }
    const start = attr(tag, "startDate");
    const instant = start ? parseApple(start) : undefined;
    if (!instant) {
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
    samples.push({
      metric: mapped.metric,
      kind: mapped.kind,
      value,
      occurred_at: instant.utc,
      localDay: instant.localDay,
      utcOffsetMinutes: instant.utcOffsetMinutes,
      sourceName: attr(tag, "sourceName") ?? "",
      device: attr(tag, "device") ?? "",
    });
  }

  const todayUtcDay = new Date().toISOString().slice(0, 10);
  const cutoff = exportLocalDay < todayUtcDay ? exportLocalDay : todayUtcDay;
  const lastBeforeExport = dayBeforeUtc(exportLocalDay);
  const dayOffsets = new Map<string, Set<number>>();
  for (const s of samples) {
    const set = dayOffsets.get(s.localDay);
    if (set) set.add(s.utcOffsetMinutes);
    else dayOffsets.set(s.localDay, new Set([s.utcOffsetMinutes]));
  }
  const dayIsClosed = (localDay: string): boolean => {
    if (localDay >= cutoff) return false;
    if (localDay !== lastBeforeExport) return true;
    const offsets = dayOffsets.get(localDay);
    if (!offsets || offsets.size === 0) return false;
    for (const off of offsets) {
      if (!(exportAt > localDayEndUtc(localDay, off))) return false;
    }
    return true;
  };

  const partialDays = new Set<string>();
  let deduped = 0;
  const closed = samples.filter((s) => {
    if (!dayIsClosed(s.localDay)) {
      partialDays.add(s.localDay);
      return false;
    }
    return true;
  });
  const partial_day_excluded = partialDays.size;

  const groups = new Map<string, Sample[]>();
  for (const s of closed) {
    const key = `${s.metric}\0${s.localDay}`;
    const list = groups.get(key);
    if (list) list.push(s);
    else groups.set(key, [s]);
  }

  type Point = {
    metric: string;
    value: number;
    occurred_at: string;
    localDay: string;
    derived: boolean;
  };
  const points: Point[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    if (!first) continue;
    let kept: Sample[];
    if (mutations.skipAppleHealthDedupe) {
      kept = group;
    } else {
      const winner = pickWinner(group, mutations.rankWearablesBelowPhone === true);
      kept = [];
      for (const s of group) {
        if (s.sourceName === winner) kept.push(s);
        else deduped += 1;
      }
    }
    if (kept.length === 0) continue;
    if (first.kind === "cumulative") {
      points.push({
        metric: first.metric,
        value: kept.reduce((a, s) => a + s.value, 0),
        occurred_at: `${first.localDay}T12:00:00.000Z`,
        localDay: first.localDay,
        derived: true,
      });
    } else {
      for (const s of kept) {
        points.push({
          metric: s.metric,
          value: s.value,
          occurred_at: s.occurred_at,
          localDay: s.localDay,
          derived: false,
        });
      }
    }
  }

  if (mutations.skipPersistAppleHealth) {
    appendAudit(vp, "allow", APPLE_HEALTH_AUDIT_TOKEN_ID);
    return {
      read,
      imported: points.length,
      duplicates: 0,
      ignored_by_type: mapToObject(ignored, ignoredOther.n),
      rejected_by_reason: mapToObject(rejected, rejectedOther.n),
      excluded_frozen: 0,
      deduped,
      replaced: 0,
      stale_export_skipped: 0,
      manual_point_kept: 0,
      forced_older: 0,
      partial_day_excluded,
      excluded_days: {
        stale_export_skipped: 0,
        manual_point_kept: 0,
        partial_day_excluded,
        excluded_frozen: 0,
        forced_older: 0,
      },
    };
  }

  const domain: Domain = "health";
  const sensitivity = FLOOR[domain];
  const store = readDomain(vp, domain);
  let imported = 0;
  let duplicates = 0;
  let excluded_frozen = 0;
  let replaced = 0;
  let stale_export_skipped = 0;
  let manual_point_kept = 0;
  let forced_older = 0;

  for (const point of points) {
    const id = `csv:${JSON.stringify([source, point.metric, point.occurred_at])}`;
    const known = store.events.find((e) => e.id === id);
    if (known) {
      const same =
        known.metrics?.[point.metric] === point.value && known.sensitivity === sensitivity;
      const isDerivedMetric = DERIVED_DAILY.has(point.metric);
      const hasOrigin = typeof known.derived_export_at === "string";
      if (
        point.derived &&
        isDerivedMetric &&
        !hasOrigin &&
        mutations.replaceWithoutDerivedOrigin !== true
      ) {
        manual_point_kept += 1;
        continue;
      }
      if (same) {
        if (
          point.derived &&
          hasOrigin &&
          known.derived_export_at !== undefined &&
          exportAt > known.derived_export_at
        ) {
          known.derived_export_at = exportAt;
        }
        duplicates += 1;
        continue;
      }
      const week = isoWeek(Date.parse(point.occurred_at));
      const frozen = store.frozenWeeks.some((f) => f.metric === point.metric && f.week === week);
      const mayReplacePoint = mutations.replaceAnyAppleHealthMetric === true && !isDerivedMetric;
      const mayReplaceDerived =
        point.derived &&
        isDerivedMetric &&
        (hasOrigin || mutations.replaceWithoutDerivedOrigin === true);
      if (
        !frozen &&
        known.sensitivity === sensitivity &&
        (mayReplacePoint || mayReplaceDerived)
      ) {
        const stale =
          hasOrigin &&
          point.derived &&
          known.derived_export_at !== undefined &&
          exportAt <= known.derived_export_at;
        if (stale && !allowOlder) {
          stale_export_skipped += 1;
          continue;
        }
        known.metrics = { [point.metric]: point.value };
        known.occurred_at = point.occurred_at;
        if (point.derived) known.derived_export_at = exportAt;
        if (stale) forced_older += 1;
        else replaced += 1;
        continue;
      }
      deny("conflicting value for an existing point");
    }
    store.events.push({
      id,
      domain,
      source,
      sensitivity,
      occurred_at: point.occurred_at,
      metrics: { [point.metric]: point.value },
      ...(point.derived ? { derived_export_at: exportAt } : {}),
    });
    imported += 1;
    const week = isoWeek(Date.parse(point.occurred_at));
    if (store.frozenWeeks.some((f) => f.metric === point.metric && f.week === week)) {
      excluded_frozen += 1;
    }
  }

  const writeReplaceAudits = (): void => {
    if (replaced > 0) {
      appendAudit(vp, "allow", `${APPLE_HEALTH_AUDIT_TOKEN_ID}:replaced=${replaced}`);
    }
    if (forced_older > 0) {
      appendAudit(
        vp,
        "allow",
        `${APPLE_HEALTH_AUDIT_TOKEN_ID}:allow-older-export:forced=${forced_older}`,
      );
    }
  };
  if (mutations.appleHealthReplaceAuditAfterCommit === true) {
    writeDomain(vp, domain, store);
    appendAudit(vp, "allow", APPLE_HEALTH_AUDIT_TOKEN_ID);
    writeReplaceAudits();
  } else {
    appendAudit(vp, "allow", APPLE_HEALTH_AUDIT_TOKEN_ID);
    writeReplaceAudits();
    writeDomain(vp, domain, store);
  }
  return {
    read,
    imported,
    duplicates,
    ignored_by_type: mapToObject(ignored, ignoredOther.n),
    rejected_by_reason: mapToObject(rejected, rejectedOther.n),
    excluded_frozen,
    deduped,
    replaced,
    stale_export_skipped,
    manual_point_kept,
    forced_older,
    partial_day_excluded,
    excluded_days: {
      stale_export_skipped,
      manual_point_kept,
      partial_day_excluded,
      excluded_frozen,
      forced_older,
    },
  };
}
