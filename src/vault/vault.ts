import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_MIN_BUCKET_SIZE,
  publishedPointCount,
} from "../contracts/aggregate.js";
import type { AuditDecision } from "../contracts/audit.js";
import { DATA_FILES } from "../contracts/domain.js";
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
} from "../contracts/sensitivity.js";
import { newRequestId } from "../contracts/tokens.js";
import { openDomainStore } from "../storage/domains.js";
import { applyAuditMigration, applyControlMigration } from "../storage/migrate.js";
import { deriveControlKey, openSqlCipher } from "../storage/sqlcipher.js";
import { openAuditLog } from "./audit.js";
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
      await record("allow", token.token_id);
      await store.insertRecord(await store.open(domain), {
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
      const visible = store.metricStats(db, metric, allowed).count;
      const floor = Math.max(DEFAULT_MIN_BUCKET_SIZE, policy.min_bucket_size, min_bucket_size);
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

  return {
    store,
    audit,
    tokens,
    ingest,
    aggregate,
    ingestEvent,
    close() {
      store.close();
      auditDb.close();
      controlDb.close();
    },
  };
}
