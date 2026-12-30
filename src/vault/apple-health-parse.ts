/**
 * Streaming Apple Health export reader (sax). Rejects DTD / entity declarations (XXE, billion laughs).
 * Never buffers the whole document — only accumulates mapped metric rows up to the record cap.
 */
import { createReadStream, openSync, fstatSync, closeSync } from "node:fs";
import type { Readable } from "node:stream";
import path from "node:path";
import { parser as createSaxParser } from "sax";
import yauzl from "yauzl";
import {
  APPLE_HEALTH_MAP,
  isAppleHealthType,
  SLEEP_ASLEEP_VALUES,
  type AppleHealthType,
} from "./apple-health-mapping.js";
import { parseAppleHealthDate } from "./apple-health-dates.js";

/** 2 GiB — real watch exports commonly land between 0.5–2 GiB. */
export const MAX_APPLE_HEALTH_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * 1_000_000 mapped records kept for the atomic batch.
 * ≈ multi-year HR (~1 sample / 5 min) plus steps / mass / HRV for the closed map;
 * beyond that refuse rather than balloon RSS before the SQL transaction.
 */
export const MAX_APPLE_HEALTH_RECORDS = 1_000_000;

export const APPLE_HEALTH_AUDIT_TOKEN_ID = "admin:import-apple-health";

export type AppleHealthRow = {
  readonly metric: string;
  readonly value: number;
  readonly occurred_at: string;
  readonly sensitivity: "public" | "internal" | "secret" | "top_secret";
  readonly type: AppleHealthType;
};

export type AppleHealthParseReport = {
  readonly rows: AppleHealthRow[];
  readonly read: number;
  readonly ignored_by_type: Readonly<Record<string, number>>;
  readonly rejected_by_reason: Readonly<Record<string, number>>;
};

export class AppleHealthImportError extends Error {}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function openXmlStream(file: string): Promise<{ stream: Readable; byteLimit: number }> {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".xml") {
    let fd: number;
    try {
      fd = openSync(file, "r");
    } catch {
      throw new AppleHealthImportError("cannot read file");
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new AppleHealthImportError("not a file");
      if (st.size > MAX_APPLE_HEALTH_BYTES) throw new AppleHealthImportError("file too large");
      const stream = createReadStream("", { fd, autoClose: true, highWaterMark: 64 * 1024 });
      return Promise.resolve({ stream, byteLimit: MAX_APPLE_HEALTH_BYTES });
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
      throw err instanceof AppleHealthImportError ? err : new AppleHealthImportError("cannot read file");
    }
  }
  if (ext === ".zip") {
    return openZipXmlStream(file);
  }
  throw new AppleHealthImportError("file must be .xml or .zip");
}

function openZipXmlStream(file: string): Promise<{ stream: Readable; byteLimit: number }> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err || !zip) {
        reject(new AppleHealthImportError("cannot read zip"));
        return;
      }
      let matched = false;
      zip.readEntry();
      zip.on("entry", (entry) => {
        const name = entry.fileName.replace(/\\/g, "/");
        const base = name.split("/").pop() ?? "";
        if (base !== "export.xml" || name.endsWith("/")) {
          zip.readEntry();
          return;
        }
        if (entry.uncompressedSize > MAX_APPLE_HEALTH_BYTES) {
          zip.close();
          reject(new AppleHealthImportError("file too large"));
          return;
        }
        matched = true;
        zip.openReadStream(entry, (streamErr, entryStream) => {
          if (streamErr || !entryStream) {
            zip.close();
            reject(new AppleHealthImportError("cannot read zip entry"));
            return;
          }
          resolve({ stream: entryStream, byteLimit: MAX_APPLE_HEALTH_BYTES });
        });
      });
      zip.on("end", () => {
        if (!matched) reject(new AppleHealthImportError("zip has no export.xml"));
      });
      zip.on("error", () => reject(new AppleHealthImportError("cannot read zip")));
    });
  });
}

function mapRecord(attrs: Record<string, string>): {
  row?: AppleHealthRow;
  ignoreType?: string;
  rejectReason?: string;
} {
  const type = attrs["type"];
  if (type === undefined) return { rejectReason: "missing_type" };
  if (!isAppleHealthType(type)) return { ignoreType: type };

  const start = attrs["startDate"];
  if (start === undefined) return { rejectReason: "invalid_date" };
  const occurred_at = parseAppleHealthDate(start);
  if (occurred_at === undefined) return { rejectReason: "invalid_date" };

  const mapped = APPLE_HEALTH_MAP[type];

  if (type === "HKCategoryTypeIdentifierSleepAnalysis") {
    const category = attrs["value"];
    if (category === undefined || !SLEEP_ASLEEP_VALUES.has(category)) {
      return { ignoreType: type };
    }
    const endRaw = attrs["endDate"];
    if (endRaw === undefined) return { rejectReason: "invalid_date" };
    const end = parseAppleHealthDate(endRaw);
    if (end === undefined) return { rejectReason: "invalid_date" };
    const minutes = (Date.parse(end) - Date.parse(occurred_at)) / 60_000;
    if (!Number.isFinite(minutes) || minutes < 0) return { rejectReason: "non_finite_value" };
    return {
      row: {
        type,
        metric: mapped.metric,
        value: minutes,
        occurred_at,
        sensitivity: mapped.sensitivity,
      },
    };
  }

  const unit = attrs["unit"];
  const raw = attrs["value"];
  if (unit === undefined || raw === undefined) return { ignoreType: type };
  const num = Number(raw);
  if (!Number.isFinite(num)) return { rejectReason: "non_finite_value" };
  const value = mapped.convert(num, unit);
  if (value === undefined || !Number.isFinite(value)) return { ignoreType: type };
  return {
    row: {
      type,
      metric: mapped.metric,
      value,
      occurred_at,
      sensitivity: mapped.sensitivity,
    },
  };
}

/** Raw-byte guard: refuse DTD / ENTITY even if split across stream chunks. */
function createDtdGuard(onHit: () => void): (chunk: string) => void {
  let tail = "";
  return (chunk: string) => {
    const window = (tail + chunk).slice(-80);
    if (/<!DOCTYPE/i.test(window) || /<!ENTITY/i.test(window)) onHit();
    tail = window;
  };
}

/**
 * Stream-parse `file` (.xml or .zip containing export.xml).
 * Aborts on DOCTYPE / ENTITY (XXE / billion laughs) and on size / record caps.
 */
export async function parseAppleHealthExport(file: string): Promise<AppleHealthParseReport> {
  const { stream, byteLimit } = await openXmlStream(file);
  const rows: AppleHealthRow[] = [];
  const ignored_by_type: Record<string, number> = {};
  const rejected_by_reason: Record<string, number> = {};
  let read = 0;
  let bytes = 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      reject(err instanceof AppleHealthImportError ? err : new AppleHealthImportError("parse failed"));
    };
    const ok = () => {
      if (settled) return;
      settled = true;
      resolve({
        rows,
        read,
        ignored_by_type: Object.freeze({ ...ignored_by_type }),
        rejected_by_reason: Object.freeze({ ...rejected_by_reason }),
      });
    };

    const forbidDtd = () => fail(new AppleHealthImportError("DTD and external entities are forbidden"));
    const guard = createDtdGuard(forbidDtd);

    const saxParser = createSaxParser(true, { trim: false, normalize: false, xmlns: false });
    saxParser.onerror = (err) => fail(new AppleHealthImportError(err.message || "parse failed"));
    saxParser.ondoctype = forbidDtd;
    saxParser.onsgmldeclaration = forbidDtd;
    saxParser.onopentag = (node) => {
      if (node.name !== "Record") return;
      read += 1;
      if (rows.length >= MAX_APPLE_HEALTH_RECORDS) {
        fail(new AppleHealthImportError("too many records"));
        return;
      }
      const attrs: Record<string, string> = {};
      for (const [k, v] of Object.entries(node.attributes)) {
        attrs[k] = typeof v === "string" ? v : String((v as { value: string }).value);
      }
      const mapped = mapRecord(attrs);
      if (mapped.ignoreType !== undefined) {
        bump(ignored_by_type, mapped.ignoreType);
        return;
      }
      if (mapped.rejectReason !== undefined) {
        bump(rejected_by_reason, mapped.rejectReason);
        return;
      }
      if (mapped.row) {
        if (rows.length >= MAX_APPLE_HEALTH_RECORDS) {
          fail(new AppleHealthImportError("too many records"));
          return;
        }
        rows.push(mapped.row);
      }
    };
    saxParser.onend = ok;

    stream.on("error", () => fail(new AppleHealthImportError("cannot read file")));
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytes += buf.length;
      if (bytes > byteLimit) {
        fail(new AppleHealthImportError("file too large"));
        return;
      }
      const text = buf.toString("utf8");
      guard(text);
      if (settled) return;
      saxParser.write(text);
    });
    stream.on("end", () => {
      if (settled) return;
      saxParser.close();
    });
  });
}
