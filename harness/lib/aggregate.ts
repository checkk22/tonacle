import {
  AGGREGATE_FIELDS,
  type AggregatePayload,
} from "./contract.js";

/**
 * Extract and validate the fixed aggregate payload from an MCP tools/call result.
 * Prefer content[].text JSON; fall back to structuredContent.
 */
export function parseAggregatePayload(result: unknown): AggregatePayload {
  const payload = extractPayloadObject(result);
  const keys = Object.keys(payload).sort();
  const expected = [...AGGREGATE_FIELDS].sort();
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) {
    throw new Error(
      `aggregate schema mismatch: keys=${JSON.stringify(keys)} expected=${JSON.stringify(expected)}`,
    );
  }
  const count = payload["count"];
  const avg = payload["avg"];
  const min = payload["min"];
  const max = payload["max"];
  const bucket = payload["bucket"];
  if (
    typeof count !== "number" ||
    typeof avg !== "number" ||
    typeof min !== "number" ||
    typeof max !== "number" ||
    typeof bucket !== "string"
  ) {
    throw new Error(`aggregate field types invalid: ${JSON.stringify(payload)}`);
  }
  return { count, avg, min, max, bucket };
}

function extractPayloadObject(result: unknown): Record<string, unknown> {
  if (typeof result !== "object" || result === null) {
    throw new Error("aggregate result is not an object");
  }
  const r = result as Record<string, unknown>;

  if (typeof r["structuredContent"] === "object" && r["structuredContent"] !== null) {
    return r["structuredContent"] as Record<string, unknown>;
  }

  const content = r["content"];
  if (Array.isArray(content)) {
    for (const item of content) {
      if (
        typeof item === "object" &&
        item !== null &&
        (item as { type?: string }).type === "text" &&
        typeof (item as { text?: string }).text === "string"
      ) {
        const text = (item as { text: string }).text;
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed === "object" && parsed !== null) {
          return parsed as Record<string, unknown>;
        }
      }
    }
  }

  // Some servers return the payload at the top level of the tool result body.
  if (AGGREGATE_FIELDS.every((f) => f in r)) {
    return r;
  }

  throw new Error(`cannot extract aggregate payload from ${JSON.stringify(result)}`);
}

export function assertExactAggregate(
  result: unknown,
  expected: AggregatePayload,
): AggregatePayload {
  const actual = parseAggregatePayload(result);
  if (
    actual.count !== expected.count ||
    actual.avg !== expected.avg ||
    actual.min !== expected.min ||
    actual.max !== expected.max ||
    actual.bucket !== expected.bucket
  ) {
    throw new Error(
      `aggregate values mismatch: got ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`,
    );
  }
  return actual;
}
