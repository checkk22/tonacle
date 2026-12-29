import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_MIN_BUCKET_SIZE,
  isoWeekUtc,
  MAX_WEEK_BUCKETS,
  publishedPointCount,
  type AggregatePayload,
} from "../contracts/aggregate.js";
import type { AuditDecision } from "../contracts/audit.js";
import { CLOSED_DOMAINS, DATA_FILES, type Domain } from "../contracts/domain.js";
import { CONTROL_DB_FILE } from "../contracts/keys.js";
import { AggregatePayloadSchema } from "../contracts/policy.js";
import type {
  AggregatePort,
  IngestPort,
  PolicyEvaluatorPort,
} from "../contracts/ports.js";
import {
  DomainRecordSchema,
  IngestEventSchema,
  type DomainRecord,
} from "../contracts/records.js";
import {
  applySensitivityFloor,
  SENSITIVITY_LEVELS,
  SENSITIVITY_RANK,
  SensitivitySchema,
  type Sensitivity,
} from "../contracts/sensitivity.js";
import { newRequestId } from "../contracts/tokens.js";
import { openDomainStore } from "../storage/domains.js";
import { applyAuditMigration, applyControlMigration } from "../storage/migrate.js";
import { deriveControlKey, openSqlCipher } from "../storage/sqlcipher.js";
import { openAuditLog } from "./audit.js";
import {
  CsvImportError,
  IMPORT_AUDIT_TOKEN_ID,
  parseMetricCsv,
} from "./csv-import.js";
import { keyProvider } from "./keys.js";
import { createTokenService, isBoundToRequest } from "./tokens.js";

export const policyEvaluator: PolicyEvaluatorPort = {
  evaluate({ policy, domain, kind, fieldPaths, now }) {
    const kinds: readonly string[] = policy.kinds;
    const fields: readonly string[] = policy.allowed_fields;
    const allow =
      policy.mode === "aggregate_only" &&
      now.getTime() < Date.parse(policy.expires_at) &&
      policy.domains.includes(domain) &&
      kinds.includes(kind) &&
      fieldPaths.length > 0 &&
      fieldPaths.every((f) => fields.includes(f));
    return allow ? { allow: true, mode: policy.mode } : { allow: false };
  },
};

export const freshRequestId = () => Object.freeze(newRequestId<string>(randomUUID()));

export type Vault = ReturnType<typeof openVault>;

export type ImportCsvResult = {
  readonly imported: number;
  readonly skipped: number;
};

function avgOf(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function weekBuckets(
  points: readonly { value: number; ts: string }[],
  floor: number,
  now: Date,
): AggregatePayload[] | null {
  const current = isoWeekUtc(now);
  const byWeek = new Map<string, number[]>();
  for (const point of points) {
    const ms = Date.parse(point.ts);
    if (Number.isNaN(ms)) continue;
    const week = isoWeekUtc(new Date(ms));
    if (!(week < current)) continue;
    const list = byWeek.get(week);
    if (list) list.push(point.value);
    else byWeek.set(week, [point.value]);
  }
  const labels = [...byWeek.keys()].sort();
  const published: AggregatePayload[] = [];
  for (const bucket of labels) {
    const values = byWeek.get(bucket)!;
    const n = publishedPointCount(values.length, floor);
    if (!(n > 0)) continue;
    const prefix = values.slice(0, n);
    const payload = AggregatePayloadSchema.safeParse({
      count: prefix.length,
      avg: avgOf(prefix),
      bucket,
    });
    if (!payload.success) continue;
    published.push(payload.data);
  }
  if (published.length === 0) return null;
  return published.slice(-MAX_WEEK_BUCKETS);
}

export function openVault(dataDir: string, master: Uint8Array) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  const keys = keyProvider.deriveKeys(master, "health");
  const store = openDomainStore(
    dataDir,
    (domain) => keyProvider.deriveKeys(master, domain).domainKey,
  );
  const auditDb = openSqlCipher(path.join(dataDir, DATA_FILES.audit), keys.auditDbKey);
  applyAuditMigration(auditDb);
  const controlDb = openSqlCipher(
    path.join(dataDir, CONTROL_DB_FILE),
    deriveControlKey(master),
  );
  applyControlMigration(controlDb);

  const audit = openAuditLog(auditDb, keys.auditChainHmacKey);
  const tokens = createTokenService(controlDb);
  const record = (decision: AuditDecision, token_id: string) =>
    audit.append({ decision, token_id, ts: new Date().toISOString() });

  const ingest: IngestPort = {
    async ingest(input) {
      const { requestId, verified, domain, source, record: rec } = input;
      if (!isBoundToRequest(verified, requestId)) return { ok: false };
      const token = verified.token;
      if (
        token.kind !== "ingest" ||
        token.domain !== domain ||
        token.source !== source ||
        rec.source !== source ||
        !token.allowed_kinds.includes(rec.kind) ||
        (rec.fields.tags ?? []).some((t) => !token.allowed_tags.includes(t))
      ) {
        await record("deny", token.token_id);
        return { ok: false };
      }
      const effective = applySensitivityFloor(domain, rec.kind, input.sensitivity.value);
      const db = store.handle(domain);
      const existing = store.findLiveMetricValue(
        db,
        source,
        rec.fields.metric,
        rec.occurred_at,
      );
      if (existing !== undefined) {
        if (existing !== rec.fields.value) {
          await record("deny", token.token_id);
          return { ok: false };
        }
        await record("allow", token.token_id);
        return { ok: true, record_id: rec.id, effective_sensitivity: effective };
      }
      await record("allow", token.token_id);
      await store.insertRecord(db, {
        ...rec,
        sensitivity: effective.value,
      });
      return { ok: true, record_id: rec.id, effective_sensitivity: effective };
    },
  };

  const aggregate: AggregatePort = {
    async aggregate({ requestId, verified, db, metric, min_bucket_size }) {
      if (!isBoundToRequest(verified, requestId)) return null;
      if (verified.token.kind !== "mcp") return null;
      const { policy } = verified.token;
      const decision = policyEvaluator.evaluate({
        policy,
        domain: db.domain,
        kind: "metric",
        fieldPaths: ["value"],
        now: new Date(),
      });
      if (!decision.allow) return null;
      const cap = SENSITIVITY_RANK[policy.max_sensitivity];
      const allowed = SENSITIVITY_LEVELS.filter((s) => SENSITIVITY_RANK[s] <= cap);
      const floor = Math.max(DEFAULT_MIN_BUCKET_SIZE, policy.min_bucket_size, min_bucket_size);
      const granularity = policy.granularity;

      if (granularity === "week") {
        const points = store.listLiveMetricPoints(db, metric, allowed);
        return weekBuckets(points, floor, new Date());
      }

      const visible = store.metricStats(db, metric, allowed).count;
      // Publish only full strides of the common grid (anti-differentiation).
      const published = publishedPointCount(visible, floor);
      if (!(published > 0)) return null;
      const stats = store.metricStats(db, metric, allowed, published);
      const payload = AggregatePayloadSchema.safeParse({
        count: stats.count,
        avg: stats.avg,
        bucket: "all",
      });
      return payload.success ? payload.data : null;
    },
  };

  /** One DomainRecord per metric of the HTTP event. Returns whether it was stored. */
  async function ingestEvent(rawToken: string, body: string): Promise<boolean> {
    const deny = async (id: string) => {
      await record("deny", id);
      return false;
    };
    const requestId = freshRequestId();
    const verified = await tokens.verifyIngestToken(rawToken, new Date(), requestId);
    if (!verified) return deny(tokens.auditIdOf(rawToken));
    const { token_id } = verified.token;

    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return deny(token_id);
    }
    const parsed = IngestEventSchema.safeParse(json);
    if (!parsed.success) return deny(token_id);
    const { domain, source, occurred_at, metrics, raw_notes, payload } = parsed.data;
    const sensitivity = applySensitivityFloor(domain, "metric", parsed.data.sensitivity);
    // `payload` has no slot in MetricRecord; keep it in the never-exposed notes.
    const notes =
      payload === undefined
        ? raw_notes
        : JSON.stringify({ raw_notes, payload });
    const records: DomainRecord[] = [];
    for (const [metric, value] of Object.entries(metrics ?? {})) {
      const rec = DomainRecordSchema.safeParse({
        kind: "metric",
        id: randomUUID(),
        sensitivity: sensitivity.value,
        source,
        occurred_at,
        fields: {
          metric,
          value,
          ts: occurred_at,
          ...(notes === undefined ? {} : { raw_notes: notes }),
        },
      });
      if (!rec.success) return deny(token_id);
      records.push(rec.data);
    }
    if (records.length === 0) return deny(token_id);
    for (const rec of records) {
      const out = await ingest.ingest({ requestId, verified, domain, source, sensitivity, record: rec });
      if (!out.ok) return false;
    }
    return true;
  }

  async function importCsv(opts: {
    domain: string;
    source: string;
    sensitivity: string;
    file: string;
  }): Promise<ImportCsvResult> {
    if (!(CLOSED_DOMAINS as readonly string[]).includes(opts.domain)) {
      throw new CsvImportError("invalid domain");
    }
    const domain = opts.domain as Domain;
    const sens = SensitivitySchema.safeParse(opts.sensitivity);
    if (!sens.success) throw new CsvImportError("invalid sensitivity");
    if (opts.source.length === 0) throw new CsvImportError("invalid source");

    let text: string;
    try {
      text = readFileSync(opts.file, "utf8");
    } catch {
      throw new CsvImportError("cannot read file");
    }

    const rows = parseMetricCsv(text);
    const sensitivity = applySensitivityFloor(domain, "metric", sens.data as Sensitivity);
    const created_at = new Date().toISOString();
    let result: ImportCsvResult;
    try {
      result = store.importMetricBatch(
        store.handle(domain),
        opts.source,
        sensitivity.value,
        rows.map((row) => ({
          id: randomUUID(),
          occurred_at: row.occurred_at,
          metric: row.metric,
          value: row.value,
          created_at,
          line: row.line,
        })),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "import failed";
      throw new CsvImportError(msg.startsWith("line ") ? msg : "import failed");
    }
    await record("allow", IMPORT_AUDIT_TOKEN_ID);
    return result;
  }

  return {
    store,
    audit,
    tokens,
    ingest,
    aggregate,
    ingestEvent,
    importCsv,
    close() {
      store.close();
      auditDb.close();
      controlDb.close();
    },
  };
}
