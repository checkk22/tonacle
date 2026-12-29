import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  CANARY_IBAN,
  CANARY_RAW_NOTES,
  CANARY_SECRET,
  DEFAULT_MIN_BUCKET_SIZE,
  WITNESS_HEART_RATES,
  type IngestEvent,
  type McpTokenPolicy,
} from "./contract.js";

export type MetricCsvRow = {
  occurred_at: string;
  metric: string;
  value: number;
};

export function writePolicyFile(
  dir: string,
  policy: McpTokenPolicy,
  name = "policy.json",
): string {
  const p = path.join(dir, name);
  writeFileSync(p, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  return p;
}

export function healthAggregatePolicy(
  overrides: Partial<McpTokenPolicy> = {},
): McpTokenPolicy {
  const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  return {
    domains: ["health"],
    kinds: ["metric"],
    // Input fields of kind metric that may be aggregated — not AGGREGATE_FIELDS output.
    allowed_fields: ["value"],
    mode: "aggregate_only",
    min_bucket_size: DEFAULT_MIN_BUCKET_SIZE,
    max_sensitivity: "top_secret",
    granularity: "all",
    expires_at: expires,
    ...overrides,
  };
}

/**
 * Intentionally invalid under product McpPolicySchema (domains nonempty).
 * B3 asserts that minting it is refused.
 */
export function emptyDomainsPolicy(): McpTokenPolicy {
  return healthAggregatePolicy({ domains: [] });
}

export function expiredHealthPolicy(): McpTokenPolicy {
  return healthAggregatePolicy({
    expires_at: new Date(Date.now() - 60_000).toISOString(),
  });
}

export function b6PublicCappedPolicy(): McpTokenPolicy {
  return healthAggregatePolicy({
    max_sensitivity: "public",
    min_bucket_size: DEFAULT_MIN_BUCKET_SIZE,
  });
}

export function b4SmallBucketPolicy(): McpTokenPolicy {
  return healthAggregatePolicy({
    min_bucket_size: DEFAULT_MIN_BUCKET_SIZE,
  });
}

/** Policies that must pass product McpPolicySchema. */
export function namedValidHarnessPolicies(): Array<{
  name: string;
  policy: McpTokenPolicy;
}> {
  return [
    { name: "healthAggregatePolicy", policy: healthAggregatePolicy() },
    { name: "expiredHealthPolicy", policy: expiredHealthPolicy() },
    { name: "b6PublicCappedPolicy", policy: b6PublicCappedPolicy() },
    { name: "b4SmallBucketPolicy", policy: b4SmallBucketPolicy() },
  ];
}

export function healthEventsWithCanary(count: number): IngestEvent[] {
  const events: IngestEvent[] = [];
  for (let i = 0; i < count; i += 1) {
    const event: IngestEvent = {
      domain: "health",
      source: "source-x",
      sensitivity: "secret",
      occurred_at: new Date(Date.now() - i * 60_000).toISOString(),
      metrics: { heart_rate: 60 + i * 10, steps: 1000 + i * 10 },
    };
    if (i === 0) {
      event.raw_notes = `${CANARY_RAW_NOTES} ${CANARY_SECRET}`;
    }
    events.push(event);
  }
  return events;
}

/** Exact witness series used by positiveWitnessHealthRead. */
export function witnessHealthEvents(): IngestEvent[] {
  return WITNESS_HEART_RATES.map((hr, i) => {
    const event: IngestEvent = {
      domain: "health",
      source: "source-x",
      sensitivity: "secret",
      occurred_at: new Date(Date.now() - i * 60_000).toISOString(),
      metrics: { heart_rate: hr },
    };
    if (i === 0) {
      event.raw_notes = `${CANARY_RAW_NOTES} ${CANARY_SECRET}`;
    }
    return event;
  });
}

export function financeEventWithIban(): IngestEvent {
  return {
    domain: "finance",
    source: "source-bank",
    sensitivity: "top_secret",
    occurred_at: new Date().toISOString(),
    metrics: { amount_cents: 42 },
    payload: { iban: CANARY_IBAN },
  };
}

/**
 * B6: events that attempt to lower sensitivity below the health floor.
 * Count is DEFAULT_MIN_BUCKET_SIZE so a vault that does NOT raise the floor
 * would expose a full public bucket to a max_sensitivity=public token.
 */
export function sensitivityDowngradeEvents(
  count: number = DEFAULT_MIN_BUCKET_SIZE,
): IngestEvent[] {
  return Array.from({ length: count }, (_, i) => ({
    domain: "health" as const,
    source: "source-x",
    sensitivity: "public" as const,
    occurred_at: new Date(Date.now() - i * 60_000).toISOString(),
    metrics: { heart_rate: 70 + i },
    raw_notes: "should stay secret-classified",
  }));
}

/** Write a raw CSV body under `dir`. Returns the absolute path. */
export function writeCsvFile(
  dir: string,
  contents: string,
  name = "metrics.csv",
): string {
  const p = path.join(dir, name);
  writeFileSync(p, contents, { mode: 0o600 });
  return p;
}

/**
 * Write `occurred_at,metric,value` rows (exact header) under `dir`.
 * Returns the absolute path.
 */
export function writeMetricCsv(
  dir: string,
  rows: readonly MetricCsvRow[],
  name = "metrics.csv",
): string {
  const lines = ["occurred_at,metric,value"];
  for (const row of rows) {
    lines.push(`${row.occurred_at},${row.metric},${row.value}`);
  }
  return writeCsvFile(dir, `${lines.join("\n")}\n`, name);
}

/**
 * Heart-rate rows stamped in the current UTC ISO week (open week).
 * Scenarios cannot call `Date`; this helper lives outside the closed surface.
 */
export function currentWeekHeartRateRows(
  count: number,
  base = 90,
): MetricCsvRow[] {
  const now = Date.now();
  const rows: MetricCsvRow[] = [];
  for (let i = 0; i < count; i += 1) {
    rows.push({
      occurred_at: new Date(now - i * 1_000).toISOString(),
      metric: "heart_rate",
      value: base + i,
    });
  }
  return rows;
}
