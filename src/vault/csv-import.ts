/**
 * Strict CSV metric import: header `occurred_at,metric,value`, no quoting.
 * Errors carry a line number and a fixed reason, never cell contents.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { METRIC_NAME_RE } from "../contracts/metric-name.js";
import { normalizeInstant } from "../contracts/time.js";

export const MAX_CSV_BYTES = 1_048_576;
export const MAX_CSV_ROWS = 10_000;
export const IMPORT_AUDIT_TOKEN_ID = "admin:import-csv";

const HEADER = "occurred_at,metric,value";
const DECIMAL = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export type CsvMetricRow = {
  readonly occurred_at: string;
  readonly metric: string;
  readonly value: number;
  readonly line: number;
};

export class CsvImportError extends Error {}

function fail(line: number, reason: string): never {
  throw new CsvImportError(`line ${line}: ${reason}`);
}

/** Reads at most MAX_CSV_BYTES + 1 bytes, whatever the file claims. */
export function readCsvFile(file: string): string {
  let bytes: Buffer;
  try {
    const fd = openSync(file, "r");
    try {
      if (!fstatSync(fd).isFile()) throw new Error("not a file");
      const buf = Buffer.alloc(MAX_CSV_BYTES + 1);
      let size = 0;
      while (size < buf.length) {
        const n = readSync(fd, buf, size, buf.length - size, null);
        if (n === 0) break;
        size += n;
      }
      bytes = buf.subarray(0, size);
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new CsvImportError("cannot read file");
  }
  if (bytes.length > MAX_CSV_BYTES) throw new CsvImportError("file too large");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CsvImportError("file is not valid UTF-8");
  }
}

/** Validates the whole file before returning any row. */
export function parseMetricCsv(text: string): CsvMetricRow[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines[0] !== HEADER) fail(1, `header must be ${HEADER}`);
  if (lines.length === 1) fail(2, "no data rows");
  if (lines.length - 1 > MAX_CSV_ROWS) fail(MAX_CSV_ROWS + 2, "too many rows");

  return lines.slice(1).map((raw, i) => {
    const line = i + 2;
    const [ts, metric, num, ...extra] = raw.split(",");
    if (ts === undefined || metric === undefined || num === undefined || extra.length > 0) {
      fail(line, "expected 3 columns");
    }
    const occurred_at = normalizeInstant(ts);
    if (occurred_at === undefined) fail(line, "occurred_at must be ISO-8601 with timezone");
    if (!METRIC_NAME_RE.test(metric)) fail(line, "invalid metric name");
    const value = DECIMAL.test(num) ? Number(num) : NaN;
    if (!Number.isFinite(value)) fail(line, "value must be a finite number");
    return { occurred_at, metric, value, line };
  });
}
