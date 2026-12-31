import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import path from "node:path";
import {
  type AggregatePayload,
  DEFAULT_MIN_BUCKET_SIZE,
  isoWeekUtc,
  MAX_WEEK_BUCKETS,
  publishedPointCount,
  type StateCountPayload,
} from "../contracts/aggregate.js";
import {
  stateWeekPublishableCounts,
  type StateWeekPoint,
} from "../contracts/state-week.js";
import type { AuditDecision } from "../contracts/audit.js";
import {
  RESERVED_APPLE_HEALTH_SOURCE,
  isReservedAppleHealthSource,
  normalizeSourceName,
  sourceIsCanonical,
} from "../contracts/apple-health-source.js";
import { CLOSED_DOMAINS, DATA_FILES } from "../contracts/domain.js";
import { CONTROL_DB_FILE } from "../contracts/keys.js";
import {
  AggregatePayloadSchema,
  policyVisibleBounds,
  StateCountPayloadSchema,
} from "../contracts/policy.js";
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
import { normalizeInstant } from "../contracts/time.js";
import { newRequestId } from "../contracts/tokens.js";
import { openDomainStore } from "../storage/domains.js";
import { applyAuditMigration, applyControlMigration } from "../storage/migrate.js";
import {
  assertAuditSchema,
  assertAuditSchemaForChainVerify,
  assertControlSchema,
  assertDataDirPathSafe,
  assertDomainSchema,
  AUDIT_ANCHOR_MISMATCH,
  auditChainNotAuthenticMessage,
  DATA_DIR_NOT_A_DIRECTORY,
  DATA_DIR_NOT_EMPTY_FOR_CREATE,
  DATA_DIR_NOT_FOUND,
  incompleteVaultMessage,
  missingVaultFiles,
  precheckExistingSchema,
  REQUIRED_VAULT_FILES,
  schemaIsEmpty,
  vaultFilePresent,
  vaultNotInitializedMessage,
} from "../storage/schema-check.js";
import { AUDIT_GENESIS, auditChainPayload } from "../contracts/audit.js";
import {
  AUDIT_JOURNAL_INTACT,
  assertResetArchivesIntact,
  auditMatchesAnchor,
  diagnoseAuditChain,
  openAuditLog,
  type AuditChainDiagnosis,
} from "./audit.js";
import { deriveControlKey, openSqlCipher } from "../storage/sqlcipher.js";
import { AppleHealthDailyRollup } from "./apple-health-daily.js";
import {
  exportDateIsFuture,
  futureExportDateMessage,
  utcTodayDay,
} from "./apple-health-dates.js";
import {
  ingestConflictAuditId,
  ingestConflictRateLimitedAuditId,
} from "../contracts/ingest.js";
import {
  MqttBlockedError,
  MqttConflictError,
  mqttAllowAuditId,
  type MqttMetricSubscription,
  type MqttStateSubscription,
} from "../contracts/mqtt.js";
import {
  APPLE_HEALTH_AUDIT_TOKEN_ID,
  AppleHealthImportError,
  streamAppleHealthExport,
  type AppleHealthRow,
} from "./apple-health-parse.js";
import {
  CsvImportError,
  IMPORT_AUDIT_TOKEN_ID,
  parseMetricCsv,
  readCsvFile,
} from "./csv-import.js";
import {
  isIngestConflictRateLimited,
  noteConflictBlockStderr,
  noteFirst429Audit,
  noteIngestConflictHits,
} from "./ingest-conflict-limit.js";
import { keyProvider } from "./keys.js";
import {
  createTokenService,
  isBoundToRequest,
  rotateAuditTokenId,
} from "./tokens.js";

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

/**
 * Thrown from `importRecords` onConflict for HTTP `/ingest`.
 * Maps to 409 CONFLICT (or 429 after the per-token conflict budget).
 */
export class IngestConflictError extends Error {
  readonly index: number;
  readonly metric: string;
  constructor(index: number, metric: string) {
    super("ingest conflict");
    this.name = "IngestConflictError";
    this.index = index;
    this.metric = metric;
  }
}

/** Result of HTTP `/ingest` after token + body checks (already audited when denied). */
export type IngestHttpResult =
  | { ok: true }
  | { ok: false; status: 403 }
  | { ok: false; status: 409; index: number; metric: string }
  | { ok: false; status: 429; retryAfterSec: number };

export type Vault = ReturnType<typeof openVault>;

type WeekFreezePort = {
  getFrozenWeek(key: {
    metric: string;
    week: string;
    max_sensitivity: string;
    min_bucket_size: number;
    not_before: string;
  }): { count: number; avg: number } | undefined;
  freezeWeek(row: {
    metric: string;
    week: string;
    max_sensitivity: string;
    min_bucket_size: number;
    not_before: string;
    count: number;
    avg: number;
    frozen_at: string;
  }): { count: number; avg: number };
};

/**
 * Closed ISO weeks: sensitivity + not_before already applied to `points`.
 * Threshold uses the server stride; a week that qualifies is published in full
 * then frozen under the policy key (max_sensitivity / min_bucket_size / not_before).
 */
function weekSeries(
  points: readonly { value: number; ts: string }[],
  floor: number,
  now: Date,
  policyKey: {
    metric: string;
    max_sensitivity: string;
    min_bucket_size: number;
    not_before: string;
  },
  freeze: WeekFreezePort,
): AggregatePayload[] | null {
  const current = isoWeekUtc(now);
  const weeks = new Map<string, number[]>();
  for (const { value, ts } of points) {
    const instant = normalizeInstant(ts);
    if (instant === undefined) continue;
    const week = isoWeekUtc(new Date(instant));
    if (week >= current) continue;
    const values = weeks.get(week);
    if (values) values.push(value);
    else weeks.set(week, [value]);
  }
  const series: AggregatePayload[] = [];
  const frozenAt = now.toISOString();
  for (const bucket of [...weeks.keys()].sort()) {
    const key = { ...policyKey, week: bucket };
    const frozen = freeze.getFrozenWeek(key);
    if (frozen) {
      const parsed = AggregatePayloadSchema.safeParse({
        count: frozen.count,
        avg: frozen.avg,
        bucket,
      });
      if (parsed.success) series.push(parsed.data);
      continue;
    }
    const values = weeks.get(bucket) ?? [];
    // Same threshold as before (stride grid); publish every visible point once met.
    if (!(publishedPointCount(values.length, floor) > 0)) continue;
    const count = values.length;
    const avg = values.reduce((a, b) => a + b, 0) / count;
    const parsed = AggregatePayloadSchema.safeParse({ count, avg, bucket });
    // Non-finite avg (overflow) omits only this week; empty series → opaque deny.
    if (!parsed.success) continue;
    const stored = freeze.freezeWeek({
      ...key,
      count: parsed.data.count,
      avg: parsed.data.avg,
      frozen_at: frozenAt,
    });
    const published = AggregatePayloadSchema.safeParse({
      count: stored.count,
      avg: stored.avg,
      bucket,
    });
    if (published.success) series.push(published.data);
  }
  return series.length > 0 ? series.slice(-MAX_WEEK_BUCKETS) : null;
}

type StateWeekFreezePort = {
  getFrozenStateWeek(key: {
    state: string;
    week: string;
    max_sensitivity: string;
    min_bucket_size: number;
    not_before: string;
  }): { counts_json: string } | undefined;
  freezeStateWeek(row: {
    state: string;
    week: string;
    max_sensitivity: string;
    min_bucket_size: number;
    not_before: string;
    counts_json: string;
    frozen_at: string;
  }): { counts_json: string };
};

function parseFrozenCounts(raw: string): Record<string, number> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const out: Record<string, number> = Object.create(null);
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      return undefined;
    }
    out[key] = value;
  }
  return out;
}

function countsToPayloads(
  counts: Record<string, number>,
  bucket: string,
): StateCountPayload[] {
  const rows: StateCountPayload[] = [];
  for (const value of Object.keys(counts).sort()) {
    const count = counts[value];
    if (count === undefined) continue;
    const parsed = StateCountPayloadSchema.safeParse({ value, count, bucket });
    if (parsed.success) rows.push(parsed.data);
  }
  return rows;
}

/**
 * Closed ISO weeks of state samples: only counts per declared value.
 * A week is omitted when any value (or sensitivity band) is under the stride.
 */
function stateWeekSeries(
  points: readonly { value: string; ts: string; sensitivity: Sensitivity }[],
  floor: number,
  now: Date,
  policyKey: {
    state: string;
    max_sensitivity: string;
    min_bucket_size: number;
    not_before: string;
  },
  freeze: StateWeekFreezePort,
  publishSensitivities: readonly Sensitivity[],
): StateCountPayload[] | null {
  const current = isoWeekUtc(now);
  const weeks = new Map<string, StateWeekPoint[]>();
  for (const { value, ts, sensitivity } of points) {
    const instant = normalizeInstant(ts);
    if (instant === undefined) continue;
    const week = isoWeekUtc(new Date(instant));
    if (week >= current) continue;
    const values = weeks.get(week);
    if (values) values.push({ value, sensitivity });
    else weeks.set(week, [{ value, sensitivity }]);
  }
  const series: StateCountPayload[] = [];
  const frozenAt = now.toISOString();
  for (const bucket of [...weeks.keys()].sort()) {
    const key = { ...policyKey, week: bucket };
    const frozen = freeze.getFrozenStateWeek(key);
    if (frozen) {
      const counts = parseFrozenCounts(frozen.counts_json);
      if (counts) series.push(...countsToPayloads(counts, bucket));
      continue;
    }
    const weekPoints = weeks.get(bucket) ?? [];
    const counts = stateWeekPublishableCounts(weekPoints, floor, publishSensitivities);
    if (counts === null) continue;
    const stored = freeze.freezeStateWeek({
      ...key,
      counts_json: JSON.stringify(counts),
      frozen_at: frozenAt,
    });
    const frozenCounts = parseFrozenCounts(stored.counts_json);
    if (frozenCounts) series.push(...countsToPayloads(frozenCounts, bucket));
  }
  if (series.length === 0) return null;
  const buckets = [...new Set(series.map((row) => row.bucket))];
  const keep = new Set(buckets.slice(-MAX_WEEK_BUCKETS));
  const capped = series.filter((row) => keep.has(row.bucket));
  return capped.length > 0 ? capped : null;
}

export const PRE_NORMALIZATION_VAULT =
  "coffre créé avant la normalisation des sources, à recréer";

function assertCanonicalStoredSources(
  controlDb: ReturnType<typeof openSqlCipher>,
  store: ReturnType<typeof openDomainStore>,
): void {
  for (const row of controlDb.listTokenGrants()) {
    if (row.kind !== "ingest") continue;
    let source: unknown;
    try {
      source = (JSON.parse(row.grant_json) as { source?: unknown }).source;
    } catch {
      throw new Error(PRE_NORMALIZATION_VAULT);
    }
    if (typeof source !== "string" || !sourceIsCanonical(source)) {
      throw new Error(PRE_NORMALIZATION_VAULT);
    }
  }
  for (const domain of CLOSED_DOMAINS) {
    for (const source of store.listDistinctSources(domain)) {
      if (!sourceIsCanonical(source)) throw new Error(PRE_NORMALIZATION_VAULT);
    }
  }
}

/** Any of the six vault filenames present on disk (including empty stubs). */
function vaultFilesTouched(dataDir: string): boolean {
  return REQUIRED_VAULT_FILES.some((name) => existsSync(path.join(dataDir, name)));
}

function precheckVaultFiles(
  dataDir: string,
  master: Uint8Array,
  opts: { auditChainVerify?: boolean; requireInitialized?: boolean },
): void {
  if (!existsSync(dataDir)) return;
  for (const domain of CLOSED_DOMAINS) {
    const file = path.join(dataDir, DATA_FILES[domain]);
    if (opts.requireInitialized) {
      assertInitializedFile(file, keyProvider.deriveKeys(master, domain).domainKey, assertDomainSchema);
    } else {
      precheckExistingSchema(
        file,
        keyProvider.deriveKeys(master, domain).domainKey,
        assertDomainSchema,
      );
    }
  }
  const auditPath = path.join(dataDir, DATA_FILES.audit);
  const controlPath = path.join(dataDir, CONTROL_DB_FILE);
  const auditAssert = opts.auditChainVerify
    ? assertAuditSchemaForChainVerify
    : assertAuditSchema;
  if (opts.requireInitialized) {
    assertInitializedFile(
      auditPath,
      keyProvider.deriveKeys(master, "health").auditDbKey,
      auditAssert,
    );
    assertInitializedFile(controlPath, deriveControlKey(master), assertControlSchema);
  } else {
    precheckExistingSchema(
      auditPath,
      keyProvider.deriveKeys(master, "health").auditDbKey,
      auditAssert,
    );
    precheckExistingSchema(controlPath, deriveControlKey(master), assertControlSchema);
  }
}

function assertInitializedFile(
  file: string,
  key: Uint8Array,
  assertSchema: (db: ReturnType<typeof openSqlCipher>) => void,
): void {
  if (!vaultFilePresent(file)) {
    throw new Error(incompleteVaultMessage(path.dirname(file), [path.basename(file)]));
  }
  const db = openSqlCipher(file, key, { readonly: true });
  try {
    if (schemaIsEmpty(db)) {
      throw new Error(incompleteVaultMessage(path.dirname(file), [path.basename(file)]));
    }
    assertSchema(db);
  } finally {
    db.close();
  }
}

export function openVault(
  dataDir: string,
  master: Uint8Array,
  opts: {
    auditChainVerify?: boolean;
    allowAuditReset?: boolean;
    /** Admin/import: refuse when no vault files exist. Only serve creates. */
    requireExistingVault?: boolean;
  } = {},
) {
  assertDataDirPathSafe(dataDir);
  const readOnly = Boolean(opts.auditChainVerify);
  const allowReset = Boolean(opts.allowAuditReset);
  const requireExisting = Boolean(opts.requireExistingVault);
  if (readOnly && allowReset) {
    throw new Error("verify-audit and reset-audit are mutually exclusive");
  }
  if (existsSync(dataDir) && !statSync(dataDir).isDirectory()) {
    throw new Error(DATA_DIR_NOT_A_DIRECTORY);
  }
  if ((readOnly || allowReset || requireExisting) && !existsSync(dataDir)) {
    throw new Error(DATA_DIR_NOT_FOUND);
  }

  const auditPath = path.join(dataDir, DATA_FILES.audit);
  const controlPath = path.join(dataDir, CONTROL_DB_FILE);
  const missing = existsSync(dataDir) ? missingVaultFiles(dataDir) : [...REQUIRED_VAULT_FILES];
  const touched = existsSync(dataDir) && vaultFilesTouched(dataDir);
  const complete = missing.length === 0;
  // R5: reset-audit may run when only audit.db is absent (other five present).
  const auditMissingForReset =
    allowReset &&
    missing.length === 1 &&
    missing[0] === DATA_FILES.audit;
  // Creating a brand-new vault (serve only): absent dir, or empty dir with no vault files.
  const creating =
    !readOnly &&
    !allowReset &&
    !requireExisting &&
    !complete &&
    !touched &&
    (!existsSync(dataDir) || readdirSync(dataDir).length === 0);

  if (requireExisting || allowReset || readOnly) {
    if (!touched) {
      throw new Error(vaultNotInitializedMessage(dataDir));
    }
    if (!complete && !auditMissingForReset) {
      throw new Error(incompleteVaultMessage(dataDir, missing));
    }
  } else if (!complete) {
    if (touched) {
      throw new Error(incompleteVaultMessage(dataDir, missing));
    }
    if (existsSync(dataDir) && readdirSync(dataDir).length > 0) {
      throw new Error(DATA_DIR_NOT_EMPTY_FOR_CREATE);
    }
  }

  // Schema / chmod only after completeness is decided — refuse must keep 0755.
  if (complete) {
    precheckVaultFiles(dataDir, master, {
      ...(opts.auditChainVerify ? { auditChainVerify: true } : {}),
      requireInitialized: true,
    });
  } else if (creating) {
    precheckVaultFiles(dataDir, master, opts);
  }

  if (!readOnly) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    chmodSync(dataDir, 0o700);
  }
  const keys = keyProvider.deriveKeys(master, "health");
  const store = openDomainStore(
    dataDir,
    (domain) => keyProvider.deriveKeys(master, domain).domainKey,
    { readonly: readOnly, allowCreate: creating },
  );
  const controlDb = openSqlCipher(controlPath, deriveControlKey(master), {
    readonly: readOnly,
  });
  let auditDb: ReturnType<typeof openSqlCipher> | undefined;
  let auditAbsent = false;
  try {
    if (schemaIsEmpty(controlDb)) {
      if (readOnly || !creating) {
        throw new Error(AUDIT_ANCHOR_MISMATCH);
      }
      applyControlMigration(controlDb);
      controlDb.seedAuditAnchor(AUDIT_GENESIS);
    }
    assertControlSchema(controlDb);
    const anchor = controlDb.readAuditAnchor();
    if (!vaultFilePresent(auditPath)) {
      if (auditMissingForReset) {
        auditAbsent = true;
      } else if (readOnly || !creating) {
        throw new Error(incompleteVaultMessage(dataDir, missingVaultFiles(dataDir)));
      }
    }
    if (!auditAbsent) {
      if (auditDb === undefined) {
        auditDb = openSqlCipher(auditPath, keys.auditDbKey, { readonly: readOnly });
      }
      const auditWasEmpty = schemaIsEmpty(auditDb);
      if (auditWasEmpty) {
        if (readOnly || !creating) {
          throw new Error(incompleteVaultMessage(dataDir, [DATA_FILES.audit]));
        }
        applyAuditMigration(auditDb);
      }
      if (!schemaIsEmpty(auditDb)) {
        if (readOnly) assertAuditSchemaForChainVerify(auditDb);
        else assertAuditSchema(auditDb);
      }
      const diagnosis: AuditChainDiagnosis | { authentic: false; reason: "missing"; first_broken_index: null; entry_count: number } =
        schemaIsEmpty(auditDb)
          ? { authentic: false, reason: "missing", first_broken_index: null, entry_count: 0 }
          : diagnoseAuditChain(auditDb, keys.auditChainHmacKey);
      const authentic = diagnosis.authentic;
      const relation = schemaIsEmpty(auditDb)
        ? "broken"
        : auditMatchesAnchor(auditDb, anchor, authentic);
      if (!schemaIsEmpty(auditDb) && !authentic && !readOnly && !allowReset) {
        const firstBroken =
          diagnosis.authentic === false && diagnosis.reason === "chain_broken"
            ? diagnosis.first_broken_index
            : null;
        throw new Error(auditChainNotAuthenticMessage(dataDir, firstBroken));
      }
      if (relation === "broken" && !readOnly && !allowReset) {
        throw new Error(AUDIT_ANCHOR_MISMATCH);
      }
      if (relation === "recover" && !readOnly) {
        const state = auditDb.auditLogState();
        if (state.tip === undefined) throw new Error(AUDIT_ANCHOR_MISMATCH);
        controlDb.writeAuditAnchor(state.count, state.tip);
      }
      if (!schemaIsEmpty(auditDb) && !allowReset) {
        assertResetArchivesIntact(dataDir, auditDb.readAuditSnapshot().rows);
      }
    }
  } catch (err) {
    store.close();
    auditDb?.close();
    controlDb.close();
    throw err;
  }
  if (auditDb === undefined && !auditAbsent) throw new Error(AUDIT_ANCHOR_MISMATCH);
  try {
    assertCanonicalStoredSources(controlDb, store);
  } catch (err) {
    store.close();
    auditDb?.close();
    controlDb.close();
    throw err;
  }
  let activeAuditDb: ReturnType<typeof openSqlCipher> | undefined = auditDb;

  let audit = activeAuditDb
    ? openAuditLog(activeAuditDb, keys.auditChainHmacKey, controlDb, {
        seedTip: !readOnly && !auditAbsent,
        repairAnchor: !readOnly && !allowReset,
        ...(auditAbsent ? {} : { auditPath }),
        dataDir,
      })
    : {
        appendNow(): never {
          throw new Error("audit log missing");
        },
        async append(): Promise<never> {
          throw new Error("audit log missing");
        },
        verify() {
          return { ok: false as const, reason: "chain_broken" as const };
        },
      };
  const tokens = createTokenService(controlDb);
  const record = (decision: AuditDecision, token_id: string) =>
    audit.append({ decision, token_id, ts: new Date().toISOString() });

  function resetAudit(): {
    ok: true;
    previous_entry_count: number;
    previous_tip_hmac: string;
    resets: number;
    archived_as: string | null;
    archived_audit_sha256: string | null;
  } {
    if (!allowReset) throw new Error("reset-audit requires --acknowledge-loss");
    const previous = controlDb.readAuditAnchor();
    if (previous === undefined) throw new Error("audit anchor missing");
    const reset_at = new Date().toISOString();
    const auditExisted = vaultFilePresent(auditPath) || existsSync(auditPath);
    let previous_audit_reset_hmac: string | null = null;
    let archived_entry_count = 0;
    let first_broken_index: number | null = null;
    let reason:
      | "chain_broken"
      | "tip_mismatch"
      | "anchor_mismatch"
      | "missing" = "missing";

    if (activeAuditDb !== undefined && !schemaIsEmpty(activeAuditDb)) {
      const diagnosis = diagnoseAuditChain(activeAuditDb, keys.auditChainHmacKey);
      archived_entry_count = diagnosis.entry_count;
      if (diagnosis.authentic) {
        const relation = auditMatchesAnchor(activeAuditDb, previous, true);
        // R6: refuse reset when the journal is intact (authentic + anchor ok/recover).
        if (relation !== "broken") {
          throw new Error(AUDIT_JOURNAL_INTACT);
        }
        reason = "anchor_mismatch";
      } else if (diagnosis.reason === "chain_broken") {
        reason = "chain_broken";
        first_broken_index = diagnosis.first_broken_index;
      } else {
        reason = "tip_mismatch";
      }
      const { rows } = activeAuditDb.readAuditSnapshot();
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        if (row && String(row.token_id).startsWith("audit_reset:")) {
          previous_audit_reset_hmac = row.hmac;
          break;
        }
      }
    } else {
      reason = "missing";
    }

    activeAuditDb?.close();
    activeAuditDb = undefined;

    let archived_as: string | null = null;
    let archived_audit_sha256: string | null = null;
    if (auditExisted) {
      const stamp = reset_at.replace(/:/g, "-");
      const archiveBase = path.join(dataDir, `audit.db.broken-${stamp}`);
      const moves: Array<{ from: string; to: string }> = [
        { from: auditPath, to: archiveBase },
        { from: `${auditPath}-wal`, to: `${archiveBase}-wal` },
        { from: `${auditPath}-shm`, to: `${archiveBase}-shm` },
      ];
      for (const m of moves) {
        if (existsSync(m.to)) {
          throw new Error(`audit archive target exists: ${path.basename(m.to)}`);
        }
      }
      const done: Array<{ from: string; to: string }> = [];
      try {
        for (const m of moves) {
          if (!existsSync(m.from)) continue;
          // Archives must be regular files (R4); refuse symlinks.
          if (!lstatSync(m.from).isFile()) {
            throw new Error(
              `audit archive source is not a regular file: ${path.basename(m.from)}`,
            );
          }
          renameSync(m.from, m.to);
          chmodSync(m.to, 0o600);
          done.push(m);
        }
      } catch (err) {
        for (const m of done.reverse()) {
          try {
            renameSync(m.to, m.from);
          } catch {
            // best-effort rollback
          }
        }
        throw err;
      }
      archived_as = path.basename(archiveBase);
      archived_audit_sha256 = createHash("sha256")
        .update(readFileSync(archiveBase))
        .digest("hex");
    }

    const token_id = `audit_reset:${JSON.stringify({
      previous_entry_count: previous.entry_count,
      previous_tip_hmac: previous.tip_hmac,
      previous_audit_reset_hmac,
      reset_at,
      archived_as,
      archived_audit_sha256,
      archived_entry_count,
      first_broken_index,
      reason,
      expected_anchor_entry_count: previous.entry_count,
      expected_anchor_tip_hmac: previous.tip_hmac,
    })}`;

    const fresh = openSqlCipher(auditPath, keys.auditDbKey);
    applyAuditMigration(fresh);
    assertAuditSchema(fresh);
    fresh.initAuditTip(AUDIT_GENESIS);
    const macKey = keys.auditChainHmacKey;
    fresh.appendAuditEntry((head, tip) => {
      const prev_hmac = head?.hmac ?? AUDIT_GENESIS;
      if (tip !== prev_hmac) throw new Error("audit chain broken");
      const entry = {
        id: (head?.id ?? 0) + 1,
        decision: "deny" as const,
        token_id,
        ts: reset_at,
        prev_hmac,
      };
      return {
        ...entry,
        hmac: createHmac("sha256", macKey)
          .update(auditChainPayload(entry))
          .digest("hex"),
      };
    });
    const state = fresh.auditLogState();
    if (state.tip === undefined) throw new Error("audit tip missing");
    controlDb.resetAuditAnchor(state.count, state.tip);
    activeAuditDb = fresh;
    audit = openAuditLog(fresh, macKey, controlDb, {
      seedTip: false,
      repairAnchor: false,
      auditPath,
      dataDir,
    });
    const after = controlDb.readAuditAnchor();
    return {
      ok: true,
      previous_entry_count: previous.entry_count,
      previous_tip_hmac: previous.tip_hmac,
      resets: after?.reset_count ?? 0,
      archived_as,
      archived_audit_sha256,
    };
  }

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
        rec.kind !== "metric" ||
        !token.allowed_kinds.includes(rec.kind) ||
        (rec.fields.tags ?? []).some((t) => !token.allowed_tags.includes(t))
      ) {
        await record("deny", token.token_id);
        return { ok: false };
      }
      const effective = applySensitivityFloor(domain, rec.kind, input.sensitivity.value);
      try {
        store.importRecords(
          store.handle(domain),
          [{ ...rec, sensitivity: effective.value }],
          (index) =>
            new IngestConflictError(
              index,
              rec.kind === "metric" ? rec.fields.metric : "",
            ),
          (counts) => {
            // Align with MQTT: skip-only imports must not write allow.
            if (counts.imported === 0) return;
            audit.appendNow({
              decision: "allow",
              token_id: token.token_id,
              ts: new Date().toISOString(),
            });
          },
        );
      } catch (err) {
        if (err instanceof IngestConflictError) {
          await record("deny", ingestConflictAuditId(token.token_id));
          return { ok: false };
        }
        throw err;
      }
      return { ok: true, record_id: rec.id, effective_sensitivity: effective };
    },
  };

  const aggregate: AggregatePort = {
    async aggregate({ requestId, verified, db, metric, min_bucket_size }) {
      if (!isBoundToRequest(verified, requestId)) return null;
      if (verified.token.kind !== "mcp") return null;
      const { policy } = verified.token;
      const metrics: readonly string[] = policy.allowed_metrics;
      if (!metrics.includes(metric)) return null;
      const cap = SENSITIVITY_RANK[policy.max_sensitivity];
      const allowed = SENSITIVITY_LEVELS.filter((s) => SENSITIVITY_RANK[s] <= cap);
      const floor = Math.max(DEFAULT_MIN_BUCKET_SIZE, policy.min_bucket_size, min_bucket_size);
      const now = new Date();
      const { notBefore, notAfter } = policyVisibleBounds(policy, now);
      const isState = store.hasStateSeries(db, metric);
      const isMetric = store.hasMetricSeries(db, metric);
      if (isState && isMetric) return null;
      if (isState) {
        const decision = policyEvaluator.evaluate({
          policy,
          domain: db.domain,
          kind: "state",
          fieldPaths: ["value"],
          now,
        });
        if (!decision.allow) return null;
        if (policy.granularity !== "week") return null;
        const series = stateWeekSeries(
          // All sensitivity bands for eligibility; publish only `allowed`.
          store.listStatePoints(db, metric, SENSITIVITY_LEVELS, notBefore, notAfter),
          floor,
          now,
          {
            state: metric,
            max_sensitivity: policy.max_sensitivity,
            min_bucket_size: policy.min_bucket_size,
            // Freeze key stays on the absolute mint floor (not the sliding lower).
            not_before: policy.not_before,
          },
          {
            getFrozenStateWeek: (key) => store.getFrozenStateWeek(db, key),
            freezeStateWeek: (row) => store.freezeStateWeek(db, row),
          },
          allowed,
        );
        if (series === null) return null;
        if (policy.window !== undefined) {
          const weeks = [...new Set(series.map((row) => row.bucket))];
          const keep = new Set(weeks.slice(-policy.window.weeks));
          const capped = series.filter((row) => keep.has(row.bucket));
          return capped.length > 0 ? capped : null;
        }
        return series;
      }
      const decision = policyEvaluator.evaluate({
        policy,
        domain: db.domain,
        kind: "metric",
        fieldPaths: ["value"],
        now: new Date(),
      });
      if (!decision.allow) return null;
      if (policy.granularity === "week") {
        const series = weekSeries(
          store.listMetricPoints(db, metric, allowed, notBefore, notAfter),
          floor,
          now,
          {
            metric,
            max_sensitivity: policy.max_sensitivity,
            min_bucket_size: policy.min_bucket_size,
            // Freeze key stays on the absolute mint floor (not the sliding lower).
            not_before: policy.not_before,
          },
          {
            getFrozenWeek: (key) => store.getFrozenWeek(db, key),
            freezeWeek: (row) => store.freezeWeek(db, row),
          },
        );
        if (series === null) return null;
        if (policy.window !== undefined) {
          const capped = series.slice(-policy.window.weeks);
          return capped.length > 0 ? capped : null;
        }
        return series;
      }
      if (policy.granularity !== "all") return null;
      const visible = store.metricStats(db, metric, allowed, notBefore, notAfter).count;
      // Publish only full strides of the common grid (anti-differentiation).
      const published = publishedPointCount(visible, floor);
      if (!(published > 0)) return null;
      const stats = store.metricStats(
        db,
        metric,
        allowed,
        notBefore,
        notAfter,
        published,
      );
      const payload = AggregatePayloadSchema.safeParse({
        count: stats.count,
        avg: stats.avg,
        bucket: "all",
      });
      return payload.success ? payload.data : null;
    },
  };

  /** Atomic mint+revoke with one audit row linking both token ids. */
  function rotateMcpToken(tokenId: string, policyInput: unknown, allowWiden = false) {
    const now = new Date();
    return tokens.rotateMcp(
      tokenId,
      policyInput,
      now,
      (fromId, toId, widen) => {
        audit.appendNow({
          decision: "allow",
          token_id: rotateAuditTokenId(fromId, toId, widen),
          ts: now.toISOString(),
        });
      },
      allowWiden,
    );
  }

  /**
   * One DomainRecord per metric of the HTTP event. All metrics, the allow
   * audit, and the control.db anchor advance share one `importRecords`
   * transaction — rolled back entirely if audit/anchor fails. A conflict on
   * any metric refuses the whole event (409 CONFLICT, deny audited with reason
   * `conflict`, zero rows). In a rejected batch, every entry through the
   * conflict that hits an existing key (same-value skips and the conflict)
   * increments the in-memory `(domain, source)` hit counter; accepted batches
   * (including pure duplicate replays) do not. After more than
   * `INGEST_CONFLICT_LIMIT` hits in a rolling hour, every write for that
   * `(domain, source)` gets 429 until older hits age out (restart clears the
   * counter). Audit/anchor failures propagate (HTTP 500) with nothing stored.
   *
   * Import keys are built server-side from `(token.domain, token.source,
   * metric, occurred_at)` — never from a client-supplied source alone.
   */
  async function ingestEvent(
    rawToken: string,
    body: string,
  ): Promise<IngestHttpResult> {
    const deny403 = async (id: string): Promise<IngestHttpResult> => {
      await record("deny", id);
      return { ok: false, status: 403 };
    };
    const requestId = freshRequestId();
    const verified = await tokens.verifyIngestToken(rawToken, new Date(), requestId);
    if (!verified) return deny403(tokens.auditIdOf(rawToken));
    const token = verified.token;
    const { token_id } = token;

    // Canonical token source before the (domain, source) budget lookup.
    const earlySource = normalizeSourceName(token.source);
    if (earlySource === undefined || isReservedAppleHealthSource(earlySource)) {
      return deny403(token_id);
    }

    // Bound before body parse: rate limit is per (domain, source), shared by tokens.
    if (isIngestConflictRateLimited(token.domain, earlySource)) {
      const noted = noteFirst429Audit(token.domain, earlySource);
      if (noted.audit) {
        await record(
          "deny",
          ingestConflictRateLimitedAuditId(token.domain, earlySource, noted.count),
        );
        noteConflictBlockStderr(token.domain, earlySource, noted.windowEndIso);
      }
      return { ok: false, status: 429, retryAfterSec: noted.retryAfterSec };
    }

    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return deny403(token_id);
    }
    const parsed = IngestEventSchema.safeParse(json);
    if (!parsed.success) return deny403(token_id);
    const { domain, source: rawSource, occurred_at, metrics, raw_notes, payload } = parsed.data;
    // Canonical form before import-key and conflict-budget construction.
    const source = normalizeSourceName(rawSource);
    const tokenSource = normalizeSourceName(token.source);
    if (
      source === undefined ||
      tokenSource === undefined ||
      isReservedAppleHealthSource(source) ||
      isReservedAppleHealthSource(tokenSource)
    ) {
      return deny403(token_id);
    }
    if (
      !isBoundToRequest(verified, requestId) ||
      token.kind !== "ingest" ||
      token.domain !== domain ||
      tokenSource !== source
    ) {
      return deny403(token_id);
    }
    // Key material comes from the verified token, not the wire `source` alone.
    const boundSource = tokenSource;
    const boundDomain = token.domain;
    const sensitivity = applySensitivityFloor(
      boundDomain,
      "metric",
      parsed.data.sensitivity,
    );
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
        source: boundSource,
        occurred_at,
        fields: {
          metric,
          value,
          ts: occurred_at,
          ...(notes === undefined ? {} : { raw_notes: notes }),
        },
      });
      if (!rec.success) return deny403(token_id);
      records.push(rec.data);
    }
    if (records.length === 0) return deny403(token_id);
    if (
      records.some(
        (rec) =>
          rec.source !== boundSource ||
          rec.kind !== "metric" ||
          !token.allowed_kinds.includes(rec.kind) ||
          (rec.fields.tags ?? []).some((t) => !token.allowed_tags.includes(t)),
      )
    ) {
      return deny403(token_id);
    }
    const db = store.handle(boundDomain);
    try {
      store.importRecords(
        db,
        records.map((rec) => ({ ...rec, sensitivity: sensitivity.value })),
        (index) => {
          const rec = records[index];
          const metric = rec?.kind === "metric" ? rec.fields.metric : "";
          return new IngestConflictError(index, metric);
        },
        (counts) => {
          // Pure duplicate replay must not grow audit.db (MQTT-aligned).
          if (counts.imported === 0) return;
          audit.appendNow({
            decision: "allow",
            token_id,
            ts: new Date().toISOString(),
          });
        },
      );
      return { ok: true };
    } catch (err) {
      if (err instanceof IngestConflictError) {
        // After rollback: only keys that existed before this POST still match.
        let hits = 0;
        for (let i = 0; i <= err.index; i++) {
          const rec = records[i];
          if (!rec) continue;
          if (rec.kind !== "metric") continue;
          const metric = rec.fields.metric;
          if (store.hasImportKey(db, boundSource, metric, rec.occurred_at)) {
            hits += 1;
          }
        }
        const noted = noteIngestConflictHits(boundDomain, boundSource, hits);
        await record("deny", ingestConflictAuditId(token_id));
        if (noted.limited) {
          const first = noteFirst429Audit(boundDomain, boundSource);
          if (noted.auditRateLimit || first.audit) {
            await record(
              "deny",
              ingestConflictRateLimitedAuditId(boundDomain, boundSource, noted.count),
            );
            noteConflictBlockStderr(boundDomain, boundSource, first.windowEndIso);
          }
          return { ok: false, status: 429, retryAfterSec: first.retryAfterSec };
        }
        return {
          ok: false,
          status: 409,
          index: err.index,
          metric: err.metric,
        };
      }
      throw err;
    }
  }

  /**
   * MQTT ingest: `import_keys` dedupe + allow-audit in the same domain transaction
   * (rollback if audit fails), matching import-csv /ingest durability.
   */
  async function ingestMqttPoint(
    sub: MqttMetricSubscription,
    occurred_at: string,
    value: number,
  ): Promise<"imported" | "skipped"> {
    if (isIngestConflictRateLimited(sub.domain, sub.source)) {
      const noted = noteFirst429Audit(sub.domain, sub.source);
      if (noted.audit) {
        audit.appendNow({
          decision: "deny",
          token_id: ingestConflictRateLimitedAuditId(sub.domain, sub.source, noted.count),
          ts: new Date().toISOString(),
        });
        noteConflictBlockStderr(sub.domain, sub.source, noted.windowEndIso);
      }
      throw new MqttBlockedError();
    }
    const sensitivity = applySensitivityFloor(sub.domain, "metric", sub.sensitivity);
    const rec = DomainRecordSchema.parse({
      kind: "metric",
      id: randomUUID(),
      sensitivity: sensitivity.value,
      source: sub.source,
      occurred_at,
      fields: {
        metric: sub.metric,
        value,
        ts: occurred_at,
      },
    });
    try {
      const counts = store.importRecords(
        store.handle(sub.domain),
        [rec],
        () => new MqttConflictError(),
        (importCounts) => {
          if (importCounts.imported !== 1) return;
          audit.appendNow({
            decision: "allow",
            token_id: mqttAllowAuditId(sub.id),
            ts: new Date().toISOString(),
          });
        },
      );
      if (counts.skipped === 1) return "skipped";
      return "imported";
    } catch (err) {
      if (err instanceof MqttConflictError) {
        const noted = noteIngestConflictHits(sub.domain, sub.source, 1);
        if (noted.limited) {
          const first = noteFirst429Audit(sub.domain, sub.source);
          if (noted.auditRateLimit || first.audit) {
            audit.appendNow({
              decision: "deny",
              token_id: ingestConflictRateLimitedAuditId(
                sub.domain,
                sub.source,
                noted.count,
              ),
              ts: new Date().toISOString(),
            });
            noteConflictBlockStderr(sub.domain, sub.source, first.windowEndIso);
          }
        }
      }
      throw err;
    }
  }

  async function ingestMqttState(
    sub: MqttStateSubscription,
    occurred_at: string,
    value: string,
  ): Promise<"imported" | "skipped"> {
    if (!sub.values.includes(value)) {
      throw new Error("unknown state value");
    }
    if (isIngestConflictRateLimited(sub.domain, sub.source)) {
      const noted = noteFirst429Audit(sub.domain, sub.source);
      if (noted.audit) {
        audit.appendNow({
          decision: "deny",
          token_id: ingestConflictRateLimitedAuditId(sub.domain, sub.source, noted.count),
          ts: new Date().toISOString(),
        });
        noteConflictBlockStderr(sub.domain, sub.source, noted.windowEndIso);
      }
      throw new MqttBlockedError();
    }
    const sensitivity = applySensitivityFloor(sub.domain, "state", sub.sensitivity);
    const rec = DomainRecordSchema.parse({
      kind: "state",
      id: randomUUID(),
      sensitivity: sensitivity.value,
      source: sub.source,
      occurred_at,
      fields: {
        state: sub.state,
        value,
        ts: occurred_at,
      },
    });
    try {
      const counts = store.importRecords(
        store.handle(sub.domain),
        [rec],
        () => new MqttConflictError(),
        (importCounts) => {
          if (importCounts.imported !== 1) return;
          audit.appendNow({
            decision: "allow",
            token_id: mqttAllowAuditId(sub.id),
            ts: new Date().toISOString(),
          });
        },
      );
      if (counts.skipped === 1) return "skipped";
      return "imported";
    } catch (err) {
      if (err instanceof MqttConflictError) {
        const noted = noteIngestConflictHits(sub.domain, sub.source, 1);
        if (noted.limited) {
          const first = noteFirst429Audit(sub.domain, sub.source);
          if (noted.auditRateLimit || first.audit) {
            audit.appendNow({
              decision: "deny",
              token_id: ingestConflictRateLimitedAuditId(
                sub.domain,
                sub.source,
                noted.count,
              ),
              ts: new Date().toISOString(),
            });
            noteConflictBlockStderr(sub.domain, sub.source, first.windowEndIso);
          }
        }
      }
      throw err;
    }
  }

  /** Local admin import. The audit row is durable before the batch commits. */
  function importCsv(opts: { domain: string; source: string; sensitivity: string; file: string }) {
    const log = (decision: AuditDecision) => {
      audit.appendNow({ decision, token_id: IMPORT_AUDIT_TOKEN_ID, ts: new Date().toISOString() });
    };
    try {
      const source = normalizeSourceName(opts.source);
      if (source === undefined) throw new CsvImportError("invalid --source");
      if (isReservedAppleHealthSource(source)) {
        throw new CsvImportError(`source "${RESERVED_APPLE_HEALTH_SOURCE}" is reserved`);
      }
      const domain = CLOSED_DOMAINS.find((d) => d === opts.domain);
      if (!domain) throw new CsvImportError("invalid --domain");
      const requested = SensitivitySchema.safeParse(opts.sensitivity);
      if (!requested.success) throw new CsvImportError("invalid --sensitivity");
      const sensitivity = applySensitivityFloor(domain, "metric", requested.data).value;
      const rows = parseMetricCsv(readCsvFile(opts.file));
      const counts = store.importRecords(
        store.handle(domain),
        rows.map(({ occurred_at, metric, value }) => ({
          kind: "metric",
          id: randomUUID(),
          sensitivity,
          source,
          occurred_at,
          fields: { metric, value, ts: occurred_at },
        })),
        (i) => new CsvImportError(`line ${rows[i]?.line}: conflicting value for an existing point`),
        () => log("allow"),
      );
      return {
        imported: counts.imported,
        skipped: counts.skipped,
        excluded_frozen: counts.excluded_frozen,
      };
    } catch (err) {
      log("deny");
      throw err instanceof CsvImportError ? err : new CsvImportError("import failed");
    }
  }

  /**
   * Local Apple Health export import (streaming XML). Domain is always `health`.
   * Two streaming passes: first groups by (metric, local day, source) with no
   * record list; second emits winning point samples. Cumulative metrics become
   * one noon-UTC point per closed local day. Reimport is idempotent; a richer
   * unfrozen day may replace (`replaced`). A frozen week never changes (conflict).
   */
  async function importAppleHealth(opts: {
    file: string;
    skipDedupe?: boolean;
    /**
     * UTC calendar day `YYYY-MM-DD` used as the closed-day ceiling.
     * Defaults to today's UTC calendar day.
     */
    todayUtcDay?: string;
    /** Injected clock for ExportDate future checks (tests). */
    now?: Date;
    /** Allow an older/equal ExportDate to rewrite derived days. */
    allowOlderExport?: boolean;
  }) {
    const log = (decision: AuditDecision, token_id = APPLE_HEALTH_AUDIT_TOKEN_ID) => {
      audit.appendNow({
        decision,
        token_id,
        ts: new Date().toISOString(),
      });
    };
    try {
      const domain = "health" as const;
      const source = RESERVED_APPLE_HEALTH_SOURCE;
      const created_at = new Date().toISOString();
      const now = opts.now ?? new Date();
      const todayUtcDay = opts.todayUtcDay ?? utcTodayDay(now);
      const allowOlder = opts.allowOlderExport === true;
      const toEntry = (
        metric: string,
        value: number,
        occurred_at: string,
        sensitivityIn: AppleHealthRow["sensitivity"],
        derivedDaily?: { localDay: string; exportAt: string; allowOlder?: boolean },
      ) => {
        const sensitivity = applySensitivityFloor(domain, "metric", sensitivityIn).value;
        return {
          row: {
            id: randomUUID(),
            kind: "metric" as const,
            sensitivity,
            source,
            occurred_at,
            payload_json: JSON.stringify({ metric, value, ts: occurred_at }),
            created_at,
            tombstoned_at: null,
          },
          point: { series: "metric" as const, metric, value, ts: occurred_at },
          ...(derivedDaily !== undefined ? { derivedDaily } : {}),
        };
      };
      const rollup = new AppleHealthDailyRollup();
      let parsed: Awaited<ReturnType<typeof streamAppleHealthExport>> | undefined;
      const counts = await store.importRecordsStreaming(
        store.handle(domain),
        async (accept) => {
          parsed = await streamAppleHealthExport(opts.file, (row) => {
            rollup.observe(row);
          });
          if (exportDateIsFuture(parsed.exportAt, now)) {
            throw new AppleHealthImportError(
              futureExportDateMessage(parsed.exportClock, now),
            );
          }
          rollup.finalize(
            parsed.exportAt,
            parsed.exportLocalDay,
            todayUtcDay,
            opts.skipDedupe === true,
          );
          await streamAppleHealthExport(opts.file, (row) => {
            if (!rollup.keepPoint(row)) return;
            accept(toEntry(row.metric, row.value, row.occurred_at, row.sensitivity));
          });
          for (const point of rollup.cumulativePoints()) {
            accept(
              toEntry(point.metric, point.value, point.occurred_at, point.sensitivity, {
                localDay: point.localDay,
                exportAt: parsed!.exportAt,
                ...(allowOlder ? { allowOlder: true } : {}),
              }),
            );
          }
        },
        () => new AppleHealthImportError("conflicting value for an existing point"),
        (live) => {
          log("allow");
          if (live.replaced > 0) {
            log("allow", `${APPLE_HEALTH_AUDIT_TOKEN_ID}:replaced=${live.replaced}`);
          }
          if (live.forced_older > 0) {
            log(
              "allow",
              `${APPLE_HEALTH_AUDIT_TOKEN_ID}:allow-older-export:forced=${live.forced_older}`,
            );
          }
        },
      );
      if (!parsed) throw new AppleHealthImportError("import failed");
      return {
        read: parsed.read,
        imported: counts.imported,
        duplicates: counts.skipped,
        ignored_by_type: parsed.ignored_by_type,
        rejected_by_reason: parsed.rejected_by_reason,
        excluded_frozen: counts.excluded_frozen,
        deduped: rollup.deduped,
        replaced: counts.replaced,
        stale_export_skipped: counts.stale_export_skipped,
        manual_point_kept: counts.manual_point_kept,
        forced_older: counts.forced_older,
        partial_day_excluded: rollup.partial_day_excluded,
        excluded_days: {
          stale_export_skipped: counts.stale_export_skipped,
          manual_point_kept: counts.manual_point_kept,
          partial_day_excluded: rollup.partial_day_excluded,
          excluded_frozen: counts.excluded_frozen,
          forced_older: counts.forced_older,
        },
      };
    } catch (err) {
      log("deny");
      throw err instanceof AppleHealthImportError ? err : new AppleHealthImportError("import failed");
    }
  }

  return {
    store,
    get audit() {
      return audit;
    },
    tokens,
    rotateMcpToken,
    ingest,
    aggregate,
    ingestEvent,
    ingestMqttPoint,
    ingestMqttState,
    importCsv,
    importAppleHealth,
    resetAudit,
    close() {
      store.close();
      activeAuditDb?.close();
      controlDb.close();
    },
  };
}
