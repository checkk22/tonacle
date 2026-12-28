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
    expires_at: expires,
    ...overrides,
  };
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
