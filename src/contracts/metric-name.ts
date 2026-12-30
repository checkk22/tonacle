/** Strict metric name: same grammar as CSV import and policy allowlists. */
export const METRIC_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/;

/** Upper bound on `allowed_metrics` in an MCP policy. */
export const MAX_ALLOWED_METRICS = 32;

export function isMetricName(value: string): boolean {
  return METRIC_NAME_RE.test(value);
}
