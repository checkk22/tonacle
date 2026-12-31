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

export function writePolicyFile(
  dir: string,
  policy: McpTokenPolicy | Record<string, unknown>,
  name = "policy.json",
): string {
  const p = path.join(dir, name);
  writeFileSync(p, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
  return p;
}

/** Legal MCP expiry ~1h from now (well under the 90-day ceiling). */
export function soonMcpExpiresAt(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString();
}

export function healthAggregatePolicy(
  overrides: Record<string, unknown> = {},
): McpTokenPolicy {
  const expires = soonMcpExpiresAt();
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
    allowed_metrics: ["heart_rate"],
    // Monday UTC midnight of the ISO week containing the Unix epoch.
    not_before: "1969-12-29T00:00:00.000Z",
    ...overrides,
  } as McpTokenPolicy;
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
