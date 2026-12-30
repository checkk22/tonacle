/**
 * Source dedupe + daily rollup for Apple Health samples.
 *
 * Memory is bounded by distinct (metric, local day, source) groups — never a
 * list of records. Cumulative metrics (`steps`, `sleep_minutes`, `active_energy`)
 * become one derived noon-UTC point per closed local day = sum of the winning
 * source. Point metrics keep every sample from the winning source that day
 * (second streaming pass).
 *
 * Source preference per (metric, local day), deterministic:
 *   1. Apple Watch (`watch`)
 *   2. Any non-phone source (`other_wearable`: Garmin, Oura, Whoop, …) —
 *      the one with the most samples that day
 *   3. iPhone / iPod (`phone`) last
 *   Ties at the same tier: lexicographically smallest sourceName (stable,
 *   independent of XML record order).
 *
 * Classification prefers the `device` attribute (model Watch / iPhone) when
 * present; otherwise the sourceName.
 *
 * Closed days only: localDay < cutoff, where cutoff is
 * `min(ExportDate local day, today UTC)` (today alone when ExportDate is absent).
 * `partial_day_excluded` counts distinct local days at or after the cutoff.
 */
import { closedDayCutoff, dailyOccurredAt } from "./apple-health-dates.js";
import type { AppleHealthRow } from "./apple-health-parse.js";

export type SourceKind = "watch" | "other_wearable" | "phone";

export type DailyDerivedPoint = {
  readonly metric: string;
  readonly value: number;
  readonly occurred_at: string;
  readonly sensitivity: AppleHealthRow["sensitivity"];
};

type SourceAgg = {
  sourceName: string;
  device: string;
  kind: AppleHealthRow["kind"];
  count: number;
  sum: number;
  sensitivity: AppleHealthRow["sensitivity"];
  metric: string;
  localDay: string;
};

/**
 * Closed union: Apple Watch first, then any non-phone wearable/app, phone last.
 * Prefer `device` (HealthKit model) when non-empty; else `sourceName`.
 */
export function classifySource(sourceName: string, device: string): SourceKind {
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

const TIER: Record<SourceKind, number> = {
  watch: 0,
  other_wearable: 1,
  phone: 2,
};

function groupKey(metric: string, localDay: string, sourceName: string): string {
  return `${metric}\0${localDay}\0${sourceName}`;
}

function dayKey(metric: string, localDay: string): string {
  return `${metric}\0${localDay}`;
}

function pickWinningSource(groups: readonly SourceAgg[]): string {
  let bestName = "";
  let bestTier = 99;
  let bestCount = -1;
  // Lexicographic scan so equal (tier, count) ties are name-stable.
  const sorted = [...groups].sort((a, b) => (a.sourceName < b.sourceName ? -1 : 1));
  for (const g of sorted) {
    const tier = TIER[classifySource(g.sourceName, g.device)];
    if (tier < bestTier || (tier === bestTier && g.count > bestCount)) {
      bestTier = tier;
      bestCount = g.count;
      bestName = g.sourceName;
    }
  }
  return bestName;
}

export class AppleHealthDailyRollup {
  private readonly groups = new Map<string, SourceAgg>();
  private cutoff: string | undefined;
  private skipDedupe = false;
  private finalized = false;
  /** metric\0day → winning sourceName (empty string means keep all sources). */
  private readonly winners = new Map<string, string>();
  deduped = 0;
  /** Distinct local days at or after the closed-day cutoff. */
  partial_day_excluded = 0;

  observe(row: AppleHealthRow): void {
    const key = groupKey(row.metric, row.localDay, row.sourceName);
    const cur = this.groups.get(key);
    if (cur) {
      cur.count += 1;
      cur.sum += row.value;
      return;
    }
    this.groups.set(key, {
      sourceName: row.sourceName,
      device: row.device,
      kind: row.kind,
      count: 1,
      sum: row.value,
      sensitivity: row.sensitivity,
      metric: row.metric,
      localDay: row.localDay,
    });
  }

  /**
   * @param todayUtcDay UTC calendar day `YYYY-MM-DD` (injected; never read from the clock here).
   */
  finalize(
    exportLocalDay: string | undefined,
    todayUtcDay: string,
    skipDedupe = false,
  ): void {
    this.skipDedupe = skipDedupe;
    this.cutoff = closedDayCutoff(exportLocalDay, todayUtcDay);
    this.deduped = 0;
    this.partial_day_excluded = 0;
    this.winners.clear();

    const partialDays = new Set<string>();
    const byDay = new Map<string, SourceAgg[]>();
    for (const g of this.groups.values()) {
      if (this.cutoff !== undefined && g.localDay >= this.cutoff) {
        partialDays.add(g.localDay);
        continue;
      }
      const dk = dayKey(g.metric, g.localDay);
      const list = byDay.get(dk);
      if (list) list.push(g);
      else byDay.set(dk, [g]);
    }
    this.partial_day_excluded = partialDays.size;

    for (const [dk, list] of byDay) {
      if (skipDedupe) {
        this.winners.set(dk, "");
        continue;
      }
      const winner = pickWinningSource(list);
      this.winners.set(dk, winner);
      for (const g of list) {
        if (g.sourceName !== winner) this.deduped += g.count;
      }
    }
    this.finalized = true;
  }

  /** Point-metric samples from the winning source on a closed day. */
  keepPoint(row: AppleHealthRow): boolean {
    if (!this.finalized) throw new Error("rollup not finalized");
    if (row.kind !== "point") return false;
    if (this.cutoff !== undefined && row.localDay >= this.cutoff) return false;
    if (this.skipDedupe) return true;
    return this.winners.get(dayKey(row.metric, row.localDay)) === row.sourceName;
  }

  /** One noon-UTC point per closed cumulative (metric, day). */
  cumulativePoints(): DailyDerivedPoint[] {
    if (!this.finalized) throw new Error("rollup not finalized");
    const totals = new Map<
      string,
      { metric: string; localDay: string; value: number; sensitivity: AppleHealthRow["sensitivity"] }
    >();
    for (const g of this.groups.values()) {
      if (g.kind !== "cumulative") continue;
      if (this.cutoff !== undefined && g.localDay >= this.cutoff) continue;
      const dk = dayKey(g.metric, g.localDay);
      const winner = this.winners.get(dk);
      if (winner === undefined) continue;
      if (!this.skipDedupe && g.sourceName !== winner) continue;
      const cur = totals.get(dk);
      if (cur) cur.value += g.sum;
      else {
        totals.set(dk, {
          metric: g.metric,
          localDay: g.localDay,
          value: g.sum,
          sensitivity: g.sensitivity,
        });
      }
    }
    const points: DailyDerivedPoint[] = [];
    for (const t of totals.values()) {
      points.push({
        metric: t.metric,
        value: t.value,
        occurred_at: dailyOccurredAt(t.localDay),
        sensitivity: t.sensitivity,
      });
    }
    points.sort((a, b) =>
      a.occurred_at < b.occurred_at
        ? -1
        : a.occurred_at > b.occurred_at
          ? 1
          : a.metric < b.metric
            ? -1
            : 1,
    );
    return points;
  }
}
