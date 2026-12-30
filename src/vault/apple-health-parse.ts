/**
 * Streaming Apple Health export reader (sax).
 * Rows are emitted via callback — never accumulated — so RSS stays O(1) in the parser.
 * iOS internal HealthData DTD (ELEMENT/ATTLIST only) is accepted; ENTITY/SYSTEM/PUBLIC/% refused.
 */
import { createReadStream, openSync, fstatSync, closeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";
import path from "node:path";
import { parser as createSaxParser } from "sax";
import yauzl from "yauzl";
import {
  APPLE_HEALTH_MAP,
  isAppleHealthType,
  SLEEP_ASLEEP_VALUES,
  type AppleHealthType,
  type MetricKind,
} from "./apple-health-mapping.js";
import {
  formatOffsetClock,
  parseAppleHealthExportDate,
  parseAppleHealthInstant,
} from "./apple-health-dates.js";

/** 2 GiB — real watch exports commonly land between 0.5–2 GiB. */
export const MAX_APPLE_HEALTH_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * Cap on *retained* (successfully mapped) records emitted to the importer.
 * Ignored/rejected Record tags do not count. Beyond this refuse rather than grow work.
 */
export const MAX_APPLE_HEALTH_RECORDS = 1_000_000;
/** Bound on distinct keys in ignored_by_type / rejected_by_reason; overflow → `__other__`. */
export const MAX_COUNTER_KEYS = 256;
/** Zip entry walk cap (directories + files). */
export const MAX_ZIP_ENTRIES = 10_000;
/** Max bytes for a buffered DOCTYPE / threat-scan window. */
export const MAX_DTD_BYTES = 64 * 1024;
/**
 * Absolute magnitude bound after strict decimal parse.
 * Covers multi-year step totals, body mass, HR, HRV; rejects 1e308-style extremes.
 */
export const MAX_APPLE_HEALTH_ABS_VALUE = 1e12;

export const APPLE_HEALTH_AUDIT_TOKEN_ID = "admin:import-apple-health";

/** Strict decimal: optional sign, no leading zeros, optional fraction; no hex/exponent/whitespace. */
const STRICT_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

export type AppleHealthRow = {
  readonly metric: string;
  readonly kind: MetricKind;
  readonly value: number;
  readonly occurred_at: string;
  /** Local calendar day that owns this sample (wake day for sleep). */
  readonly localDay: string;
  /** Minutes east of UTC from the sample's startDate / endDate offset. */
  readonly utcOffsetMinutes: number;
  readonly sensitivity: "public" | "internal" | "secret" | "top_secret";
  readonly type: AppleHealthType;
  readonly sourceName: string;
  readonly device: string;
};

export type AppleHealthParseReport = {
  readonly read: number;
  readonly retained: number;
  /** Canonical UTC instant of ExportDate (required). */
  readonly exportAt: string;
  /** Export wall clock with its own offset, for refusal messages. */
  readonly exportClock: string;
  /** Local calendar day of ExportDate. */
  readonly exportLocalDay: string;
  readonly ignored_by_type: Readonly<Record<string, number>>;
  readonly rejected_by_reason: Readonly<Record<string, number>>;
};

export class AppleHealthImportError extends Error {}

/** Map-backed counter: immune to `__proto__` / `toString` pollution on plain objects. */
export class BoundedKeyCounter {
  private readonly map = new Map<string, number>();
  private other = 0;

  bump(key: string): void {
    const cur = this.map.get(key);
    if (cur !== undefined) {
      this.map.set(key, cur + 1);
      return;
    }
    if (this.map.size >= MAX_COUNTER_KEYS) {
      this.other += 1;
      return;
    }
    this.map.set(key, 1);
  }

  toObject(): Record<string, number> {
    const out: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const [k, v] of this.map) out[k] = v;
    if (this.other > 0) out["__other__"] = this.other;
    return out;
  }
}

export function parseStrictDecimal(raw: string): number | undefined {
  if (!STRICT_DECIMAL_RE.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  if (Math.abs(n) > MAX_APPLE_HEALTH_ABS_VALUE) return undefined;
  return n;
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

/** Only root `export.xml` or `apple_health_export/export.xml` — never nested decoys. */
export function isAllowedZipExportPath(name: string): boolean {
  const n = name.replace(/\\/g, "/");
  return n === "export.xml" || n === "apple_health_export/export.xml";
}

function openZipXmlStream(file: string): Promise<{ stream: Readable; byteLimit: number }> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false }, (err, zip) => {
      if (err || !zip) {
        reject(new AppleHealthImportError("cannot read zip"));
        return;
      }
      const matches: yauzl.Entry[] = [];
      let entryCount = 0;
      let settled = false;
      const fail = (msg: string) => {
        if (settled) return;
        settled = true;
        try {
          zip.close();
        } catch {
          /* */
        }
        reject(new AppleHealthImportError(msg));
      };
      zip.readEntry();
      zip.on("entry", (entry) => {
        entryCount += 1;
        if (entryCount > MAX_ZIP_ENTRIES) {
          fail("zip has too many entries");
          return;
        }
        const name = entry.fileName.replace(/\\/g, "/");
        if (!name.endsWith("/") && isAllowedZipExportPath(name)) {
          matches.push(entry);
        }
        zip.readEntry();
      });
      zip.on("end", () => {
        if (settled) return;
        if (matches.length === 0) {
          fail("zip has no export.xml");
          return;
        }
        if (matches.length > 1) {
          fail("zip has multiple export.xml candidates");
          return;
        }
        const entry = matches[0];
        if (!entry) {
          fail("zip has no export.xml");
          return;
        }
        if (entry.uncompressedSize > MAX_APPLE_HEALTH_BYTES) {
          fail("file too large");
          return;
        }
        zip.openReadStream(entry, (streamErr, entryStream) => {
          if (streamErr || !entryStream) {
            fail("cannot read zip entry");
            return;
          }
          settled = true;
          entryStream.on("end", () => {
            try {
              zip.close();
            } catch {
              /* */
            }
          });
          entryStream.on("error", () => {
            try {
              zip.close();
            } catch {
              /* */
            }
          });
          resolve({ stream: entryStream, byteLimit: MAX_APPLE_HEALTH_BYTES });
        });
      });
      zip.on("error", () => fail("cannot read zip"));
    });
  });
}

/**
 * Accept only an internal HealthData DTD with ELEMENT/ATTLIST declarations
 * and XML comments. Reject ENTITY, SYSTEM, PUBLIC, parameter-entity `%`,
 * and processing instructions (`<?...?>`).
 */
export function isAllowedHealthDataDtd(doctypeBody: string): boolean {
  if (doctypeBody.length > MAX_DTD_BYTES) return false;
  const trimmed = doctypeBody.trim();
  const m = /^HealthData\s*\[([\s\S]*)\]\s*$/i.exec(trimmed);
  if (!m) return false;
  const subset = m[1] ?? "";
  if (subset.length > MAX_DTD_BYTES) return false;
  if (/<!ENTITY/i.test(subset) || /\bSYSTEM\b/i.test(subset) || /\bPUBLIC\b/i.test(subset)) {
    return false;
  }
  if (subset.includes("%")) return false;
  // Strip comments then require every declaration be ELEMENT or ATTLIST;
  // refuse processing instructions and any other leftover markup.
  const noComments = subset.replace(/<!--[\s\S]*?-->/g, " ");
  if (/<\?/.test(noComments)) return false;
  const decls = noComments.match(/<![\s\S]*?>/g) ?? [];
  if (decls.length === 0) return false;
  for (const d of decls) {
    if (!/^<!(?:ELEMENT|ATTLIST)\b/i.test(d)) return false;
  }
  const remainder = noComments.replace(/<![\s\S]*?>/g, " ");
  if (remainder.trim().length > 0) return false;
  return true;
}

/**
 * Scan the full pending window (not a fixed 80-byte tail) for XXE / entity threats
 * and processing instructions inside the DOCTYPE subset — including when `<` / `?`
 * arrive on opposite chunk boundaries. DOCTYPE itself is allowed; ELEMENT/ATTLIST
 * validation still happens in `isAllowedHealthDataDtd` / sax ondoctype.
 */
export function createMarkupGuard(onThreat: () => void): (chunk: string) => void {
  let pending = "";
  return (chunk: string) => {
    pending += chunk;
    if (pending.length > MAX_DTD_BYTES * 2) {
      pending = pending.slice(-MAX_DTD_BYTES);
    }
    if (/<!ENTITY/i.test(pending)) {
      onThreat();
      return;
    }
    // SYSTEM/PUBLIC/% / <? only matter inside a DOCTYPE we have started buffering.
    const dt = pending.search(/<!DOCTYPE/i);
    if (dt >= 0) {
      const fromDt = pending.slice(dt);
      if (/\bSYSTEM\b/i.test(fromDt) || /\bPUBLIC\b/i.test(fromDt) || fromDt.includes("%")) {
        onThreat();
        return;
      }
      // Raw window from `<!DOCTYPE` through `]>` (or end of buffer while open).
      const end = fromDt.indexOf("]>");
      const window = end >= 0 ? fromDt.slice(0, end + 2) : fromDt;
      if (window.includes("<?")) {
        onThreat();
      }
    }
  };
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
  const startInstant = parseAppleHealthInstant(start);
  if (startInstant === undefined) return { rejectReason: "invalid_date" };
  const occurred_at = startInstant.utc;

  const mapped = APPLE_HEALTH_MAP[type];
  const sourceName = attrs["sourceName"] ?? "";
  const device = attrs["device"] ?? "";

  if (type === "HKCategoryTypeIdentifierSleepAnalysis") {
    const category = attrs["value"];
    if (category === undefined || !SLEEP_ASLEEP_VALUES.has(category)) {
      return { ignoreType: type };
    }
    const endRaw = attrs["endDate"];
    if (endRaw === undefined) return { rejectReason: "invalid_date" };
    const endInstant = parseAppleHealthInstant(endRaw);
    if (endInstant === undefined) return { rejectReason: "invalid_date" };
    const minutes = (Date.parse(endInstant.utc) - Date.parse(occurred_at)) / 60_000;
    if (!Number.isFinite(minutes)) return { rejectReason: "non_finite_value" };
    if (minutes < 0) return { rejectReason: "negative_value" };
    if (minutes > MAX_APPLE_HEALTH_ABS_VALUE) return { rejectReason: "out_of_range" };
    return {
      row: {
        type,
        metric: mapped.metric,
        kind: mapped.kind,
        value: minutes,
        occurred_at,
        localDay: endInstant.localDay,
        utcOffsetMinutes: endInstant.utcOffsetMinutes,
        sensitivity: mapped.sensitivity,
        sourceName,
        device,
      },
    };
  }

  const unit = attrs["unit"];
  const raw = attrs["value"];
  if (unit === undefined || raw === undefined) return { ignoreType: type };
  const num = parseStrictDecimal(raw);
  if (num === undefined) return { rejectReason: "invalid_value" };
  if (!mapped.allowNegative && num < 0) return { rejectReason: "negative_value" };
  const value = mapped.convert(num, unit);
  if (value === undefined || !Number.isFinite(value)) return { ignoreType: type };
  if (!mapped.allowNegative && value < 0) return { rejectReason: "negative_value" };
  if (Math.abs(value) > MAX_APPLE_HEALTH_ABS_VALUE) return { rejectReason: "out_of_range" };
  return {
    row: {
      type,
      metric: mapped.metric,
      kind: mapped.kind,
      value,
      occurred_at,
      localDay: startInstant.localDay,
      utcOffsetMinutes: startInstant.utcOffsetMinutes,
      sensitivity: mapped.sensitivity,
      sourceName,
      device,
    },
  };
}

/**
 * Stream-parse `file`, calling `onRow` for each retained mapped record (no row array).
 * Aborts on hostile DTD / ENTITY and on size / retained-record caps.
 */
export async function streamAppleHealthExport(
  file: string,
  onRow: (row: AppleHealthRow) => void,
): Promise<AppleHealthParseReport> {
  const { stream, byteLimit } = await openXmlStream(file);
  const ignored = new BoundedKeyCounter();
  const rejected = new BoundedKeyCounter();
  let read = 0;
  let retained = 0;
  let bytes = 0;
  let exportAt: string | undefined;
  let exportClock: string | undefined;
  let exportLocalDay: string | undefined;
  let exportDateCount = 0;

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
      if (exportAt === undefined || exportLocalDay === undefined || exportClock === undefined) {
        fail(new AppleHealthImportError("ExportDate is required"));
        return;
      }
      settled = true;
      resolve({
        read,
        retained,
        exportAt,
        exportClock,
        exportLocalDay,
        ignored_by_type: Object.freeze(ignored.toObject()),
        rejected_by_reason: Object.freeze(rejected.toObject()),
      });
    };

    const forbidHostile = () =>
      fail(new AppleHealthImportError("DTD and external entities are forbidden"));
    const guard = createMarkupGuard(forbidHostile);
    const decoder = new StringDecoder("utf8");

    const saxParser = createSaxParser(true, { trim: false, normalize: false, xmlns: false });
    saxParser.onerror = () => fail(new AppleHealthImportError("parse failed"));
    saxParser.ondoctype = (doctype: string) => {
      if (!isAllowedHealthDataDtd(doctype)) forbidHostile();
    };
    saxParser.onopentag = (node) => {
      if (node.name.toLowerCase() === "exportdate" && node.name !== "ExportDate") {
        fail(new AppleHealthImportError("ExportDate tag case is invalid"));
        return;
      }
      if (node.name === "ExportDate") {
        exportDateCount += 1;
        if (exportDateCount > 1) {
          fail(new AppleHealthImportError("multiple ExportDate"));
          return;
        }
        const raw = node.attributes["value"];
        const value = typeof raw === "string" ? raw : raw !== undefined ? String((raw as { value: string }).value) : undefined;
        if (value === undefined) {
          fail(new AppleHealthImportError("ExportDate is required"));
          return;
        }
        const instant = parseAppleHealthInstant(value);
        if (!instant) {
          fail(new AppleHealthImportError("ExportDate is required"));
          return;
        }
        const parsed = parseAppleHealthExportDate(value);
        if (!parsed) {
          fail(new AppleHealthImportError("ExportDate offset out of range"));
          return;
        }
        exportAt = parsed.utc;
        exportLocalDay = parsed.localDay;
        exportClock = formatOffsetClock(new Date(parsed.utc), parsed.utcOffsetMinutes);
        return;
      }
      if (node.name !== "Record") return;
      read += 1;
      const attrs: Record<string, string> = {};
      for (const [k, v] of Object.entries(node.attributes)) {
        attrs[k] = typeof v === "string" ? v : String((v as { value: string }).value);
      }
      const mapped = mapRecord(attrs);
      if (mapped.ignoreType !== undefined) {
        ignored.bump(mapped.ignoreType);
        return;
      }
      if (mapped.rejectReason !== undefined) {
        rejected.bump(mapped.rejectReason);
        return;
      }
      if (mapped.row) {
        if (retained >= MAX_APPLE_HEALTH_RECORDS) {
          fail(new AppleHealthImportError("too many records"));
          return;
        }
        retained += 1;
        onRow(mapped.row);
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
      const text = decoder.write(buf);
      if (text.length === 0) return;
      guard(text);
      if (settled) return;
      try {
        saxParser.write(text);
      } catch (err) {
        fail(err);
      }
    });
    stream.on("end", () => {
      if (settled) return;
      try {
        const rest = decoder.end();
        if (rest.length > 0) {
          guard(rest);
          if (!settled) saxParser.write(rest);
        }
        if (!settled) saxParser.close();
      } catch (err) {
        fail(err);
      }
    });
  });
}

/** Test helper: collect retained rows (only for small fixtures). */
export async function parseAppleHealthExport(
  file: string,
): Promise<AppleHealthParseReport & { rows: AppleHealthRow[] }> {
  const rows: AppleHealthRow[] = [];
  const report = await streamAppleHealthExport(file, (row) => {
    rows.push(row);
  });
  return { ...report, rows };
}
