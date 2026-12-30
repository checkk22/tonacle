/**
 * Closed set of Apple Health metrics that become one noon-UTC point per local day.
 * Only these may replace an unfrozen existing import key; point metrics never replace.
 */
export const DERIVED_DAILY_METRICS = ["steps", "sleep_minutes", "active_energy"] as const;

export type DerivedDailyMetric = (typeof DERIVED_DAILY_METRICS)[number];

export const DERIVED_DAILY_METRIC_SET: ReadonlySet<DerivedDailyMetric> = new Set(
  DERIVED_DAILY_METRICS,
);

export function isDerivedDailyMetric(metric: string): metric is DerivedDailyMetric {
  return (DERIVED_DAILY_METRIC_SET as ReadonlySet<string>).has(metric);
}
