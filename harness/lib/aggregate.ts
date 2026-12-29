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
  return parsePayloadRecord(payload);
}

/**
 * Week-mode aggregate: a chronological array of AggregatePayload objects.
 * Each element must have exactly AGGREGATE_FIELDS keys.
 *
 * MCP `structuredContent` is a record, so week series travel as JSON text in
 * `content[].text`. A top-level array is also accepted.
 */
export function parseWeekAggregateSeries(result: unknown): AggregatePayload[] {
  const series = extractPayloadArray(result);
  if (series.length === 0) {
    throw new Error("week aggregate series must be a non-empty array");
  }
  const parsed: AggregatePayload[] = [];
  for (const item of series) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`week aggregate element is not an object: ${JSON.stringify(item)}`);
    }
    parsed.push(parsePayloadRecord(item as Record<string, unknown>));
  }
  for (let i = 1; i < parsed.length; i += 1) {
    const prev = parsed[i - 1]!;
    const cur = parsed[i]!;
    if (!(prev.bucket < cur.bucket)) {
      throw new Error(
        `week aggregate series is not chronological: ${JSON.stringify(parsed.map((p) => p.bucket))}`,
      );
    }
  }
  return parsed;
}

function parsePayloadRecord(payload: Record<string, unknown>): AggregatePayload {
  const keys = Object.keys(payload).sort();
  const expected = [...AGGREGATE_FIELDS].sort();
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) {
    throw new Error(
      `aggregate schema mismatch: keys=${JSON.stringify(keys)} expected=${JSON.stringify(expected)}`,
    );
  }
  const count = payload["count"];
  const avg = payload["avg"];
  const bucket = payload["bucket"];
  if (
    typeof count !== "number" ||
    typeof avg !== "number" ||
    typeof bucket !== "string"
  ) {
    throw new Error(`aggregate field types invalid: ${JSON.stringify(payload)}`);
  }
  return { count, avg, bucket };
}

function extractPayloadObject(result: unknown): Record<string, unknown> {
  if (typeof result !== "object" || result === null) {
    throw new Error("aggregate result is not an object");
  }
  const r = result as Record<string, unknown>;

  if (typeof r["structuredContent"] === "object" && r["structuredContent"] !== null) {
    return r["structuredContent"] as Record<string, unknown>;
  }

  const fromText = parseContentJson(r);
  if (fromText !== undefined && typeof fromText === "object" && fromText !== null && !Array.isArray(fromText)) {
    return fromText as Record<string, unknown>;
  }

  // Some servers return the payload at the top level of the tool result body.
  if (AGGREGATE_FIELDS.every((f) => f in r)) {
    return r;
  }

  throw new Error(`cannot extract aggregate payload from ${JSON.stringify(result)}`);
}

function extractPayloadArray(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  if (typeof result !== "object" || result === null) {
    throw new Error("week aggregate result is not an object");
  }
  const r = result as Record<string, unknown>;

  if (Array.isArray(r["structuredContent"])) {
    return r["structuredContent"];
  }
  const wrapped = r["structuredContent"];
  if (
    typeof wrapped === "object" &&
    wrapped !== null &&
    Array.isArray((wrapped as { buckets?: unknown }).buckets)
  ) {
    return (wrapped as { buckets: unknown[] }).buckets;
  }

  const fromText = parseContentJson(r);
  if (Array.isArray(fromText)) return fromText;

  throw new Error(`cannot extract week aggregate series from ${JSON.stringify(result)}`);
}

function parseContentJson(r: Record<string, unknown>): unknown {
  const content = r["content"];
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (
      typeof item === "object" &&
      item !== null &&
      (item as { type?: string }).type === "text" &&
      typeof (item as { text?: string }).text === "string"
    ) {
      const text = (item as { text: string }).text;
      return JSON.parse(text) as unknown;
    }
  }
  return undefined;
}

export function assertExactAggregate(
  result: unknown,
  expected: AggregatePayload,
): AggregatePayload {
  const actual = parseAggregatePayload(result);
  if (
    actual.count !== expected.count ||
    actual.avg !== expected.avg ||
    actual.bucket !== expected.bucket
  ) {
    throw new Error(
      `aggregate values mismatch: got ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`,
    );
  }
  return actual;
}

export function assertExactWeekSeries(
  result: unknown,
  expected: AggregatePayload[],
): AggregatePayload[] {
  const actual = parseWeekAggregateSeries(result);
  if (actual.length !== expected.length) {
    throw new Error(
      `week series length mismatch: got ${actual.length} expected ${expected.length}`,
    );
  }
  for (let i = 0; i < expected.length; i += 1) {
    const a = actual[i]!;
    const e = expected[i]!;
    if (a.count !== e.count || a.avg !== e.avg || a.bucket !== e.bucket) {
      throw new Error(
        `week series mismatch at ${i}: got ${JSON.stringify(a)} expected ${JSON.stringify(e)}`,
      );
    }
  }
  return actual;
}
