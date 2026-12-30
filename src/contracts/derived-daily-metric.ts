/**
 * Closed set of Apple Health metrics that become one noon-UTC point per local day.
 * Storage marks those rows in `derived_daily_points`; only an origin-tagged row
 * may be replaced by a later export. Point metrics and raw CSV/MQTT/ingest never replace.
 */
export const DERIVED_DAILY_METRICS = ["steps", "sleep_minutes", "active_energy"] as const;

export type DerivedDailyMetric = (typeof DERIVED_DAILY_METRICS)[number];

export const DERIVED_DAILY_METRIC_SET: ReadonlySet<DerivedDailyMetric> = new Set(
  DERIVED_DAILY_METRICS,
);

export function isDerivedDailyMetric(metric: string): metric is DerivedDailyMetric {
  return (DERIVED_DAILY_METRIC_SET as ReadonlySet<string>).has(metric);
}
