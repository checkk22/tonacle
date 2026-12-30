/** Helpers for the CSV import / week aggregate scenario. */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAggregatePayload } from "./aggregate.js";
import { runTonacle, type CliResult } from "./cli.js";
import {
  MAX_WEEK_BUCKETS,
  type AggregatePayload,
  type McpTokenPolicy,
} from "./contract.js";
import { mintHealthAggregateToken, type VaultSession } from "./session.js";

const HEADER = "occurred_at,metric,value";

/** `heart_rate` rows, one minute apart from `start`. */
export function csvLines(start: string, values: readonly (number | string)[]): string[] {
  const t0 = Date.parse(start);
  return values.map((v, i) => `${new Date(t0 + i * 60_000).toISOString()},heart_rate,${v}`);
}

/** Rows at the Monday start of the current ISO UTC week. */
export function currentWeekCsvLines(values: readonly number[]): string[] {
  const monday = new Date();
  monday.setUTCHours(0, 0, 0, 0);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return csvLines(monday.toISOString(), values);
}

export function importHealthCsv(
  session: VaultSession,
  lines: readonly string[],
  sensitivity: McpTokenPolicy["max_sensitivity"] = "secret",
  source = "csv-watch",
): Promise<CliResult> {
  const file = path.join(session.ws.root, "import.csv");
  writeFileSync(file, `${[HEADER, ...lines].join("\n")}\n`, { mode: 0o600 });
  return runTonacle([
    "admin", "import-csv",
    "--data-dir", session.ws.dataDir,
    "--master-key-file", session.ws.masterKeyFile,
    "--domain", "health",
    "--source", source,
    "--sensitivity", sensitivity,
    "--file", file,
  ]);
}

export function mintWeekToken(
  session: VaultSession,
  overrides: Record<string, unknown> = {},
): Promise<{ token: string; token_id: string }> {
  return mintHealthAggregateToken(session, { granularity: "week", ...overrides });
}

export function assertImportCounts(
  res: CliResult,
  imported: number,
  skipped: number,
  excluded_frozen = 0,
): void {
  if (res.code !== 0) throw new Error(`import-csv failed (${res.code}): ${res.stderr}`);
  const actual: unknown = JSON.parse(res.stdout);
  if (!isDeepStrictEqual(actual, { imported, skipped, excluded_frozen })) {
    throw new Error(
      `import counts mismatch: got ${res.stdout} expected ${imported}/${skipped}/${excluded_frozen}`,
    );
  }
}

/** The whole output must be the fixed `line N: reason` message. */
export function assertImportRejected(res: CliResult, line: number, reason: string): void {
  if (res.code === 0 || res.code === null || res.stdout !== "" || res.stderr !== `line ${line}: ${reason}\n`) {
    throw new Error(`expected rejection at line ${line} (${reason}); got ${res.code}: ${res.stdout}${res.stderr}`);
  }
}

/** CSV import refused before any row (reserved / invalid source). */
export function assertImportSourceRejected(res: CliResult, reason: string): void {
  if (res.code === 0 || res.code === null || res.stdout !== "" || res.stderr !== `${reason}\n`) {
    throw new Error(`expected CSV source rejection (${reason}); got ${res.code}: ${res.stdout}${res.stderr}`);
  }
}

export function assertNoCsvLeak(session: VaultSession, extra: string, needles: readonly string[]): void {
  const blob = [session.server.stdout, session.server.stderr, ...session.rawMcpBodies, extra].join("\n");
  for (const needle of needles) {
    if (blob.includes(needle)) throw new Error(`CSV content leaked: ${needle}`);
  }
}

/** Both MCP channels must carry the same bounded, chronological list of exact payloads. */
export function assertExactWeekSeries(result: unknown, expected: AggregatePayload[]): void {
  const r = result as { content?: { text?: string }[]; structuredContent?: unknown };
  if (r.content?.length !== 1) throw new Error("week result must have one content item");
  const series: unknown = JSON.parse(r.content[0]?.text ?? "null");
  if (!Array.isArray(series) || series.length === 0 || series.length > MAX_WEEK_BUCKETS) {
    throw new Error(`week series is not a bounded non-empty list: ${JSON.stringify(series)}`);
  }
  if (!isDeepStrictEqual(r.structuredContent, { buckets: series })) {
    throw new Error("week structuredContent differs from content");
  }
  const actual = series.map((item) => parseAggregatePayload({ structuredContent: item }));
  actual.forEach((item, i) => {
    const prev = actual[i - 1];
    if (!/^\d{4}-W\d{2}$/.test(item.bucket) || (prev && prev.bucket >= item.bucket)) {
      throw new Error(`invalid or unordered week bucket: ${item.bucket}`);
    }
  });
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(`week series mismatch: got ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`);
  }
}
