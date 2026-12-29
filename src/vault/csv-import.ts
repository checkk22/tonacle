/**
 * Strict CSV metric import: header `occurred_at,metric,value` only.
 * Errors report line number + reason and never echo cell contents.
 */

export const MAX_CSV_BYTES = 1_048_576;
export const MAX_CSV_ROWS = 10_000;
export const IMPORT_AUDIT_TOKEN_ID = "admin:import-csv";

const HEADER = "occurred_at,metric,value";
const ISO_TZ =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export type CsvMetricRow = {
  readonly occurred_at: string;
  readonly metric: string;
  readonly value: number;
  readonly line: number;
};

export class CsvImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CsvImportError";
  }
}

function fail(line: number | undefined, reason: string): never {
  if (line === undefined) throw new CsvImportError(reason);
  throw new CsvImportError(`line ${line}: ${reason}`);
}

/** Normalize a timezone-aware ISO-8601 timestamp to UTC (`...Z`). */
export function normalizeOccurredAt(raw: string, line: number): string {
  if (!ISO_TZ.test(raw)) fail(line, "invalid timestamp");
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) fail(line, "invalid timestamp");
  return new Date(ms).toISOString();
}

function parseValue(raw: string, line: number): number {
  if (raw.trim() === "" || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) {
    fail(line, "invalid number");
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) fail(line, "non-finite number");
  return value;
}

function parseMetric(raw: string, line: number): string {
  if (raw.length === 0) fail(line, "empty metric");
  if (raw.includes(",") || raw.includes("\n") || raw.includes("\r")) {
    fail(line, "invalid metric");
  }
  return raw;
}

/**
 * Parse an entire CSV buffer. All-or-nothing: any invalid line throws before
 * any row is returned.
 */
export function parseMetricCsv(text: string): CsvMetricRow[] {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_CSV_BYTES) fail(undefined, "file too large");

  const normalized = text.replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r?\n/);
  // Drop a single trailing empty line from a final newline.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) fail(undefined, "empty file");

  const header = lines[0];
  if (header !== HEADER) fail(1, "invalid header");

  const dataLines = lines.slice(1);
  if (dataLines.length === 0) fail(undefined, "no data rows");
  if (dataLines.length > MAX_CSV_ROWS) fail(undefined, "too many rows");

  const rows: CsvMetricRow[] = [];
  const seen = new Map<string, number>();

  for (let i = 0; i < dataLines.length; i += 1) {
    const line = i + 2;
    const raw = dataLines[i]!;
    if (raw === "") fail(line, "empty line");
    const parts = raw.split(",");
    if (parts.length !== 3) fail(line, "expected 3 columns");
    const occurred_at = normalizeOccurredAt(parts[0]!, line);
    const metric = parseMetric(parts[1]!, line);
    const value = parseValue(parts[2]!, line);
    const key = `${metric}\0${occurred_at}`;
    const prior = seen.get(key);
    if (prior !== undefined) {
      if (prior !== value) fail(line, "conflicting value");
      continue;
    }
    seen.set(key, value);
    rows.push({ occurred_at, metric, value, line });
  }

  if (rows.length === 0) fail(undefined, "no data rows");
  return rows;
}
