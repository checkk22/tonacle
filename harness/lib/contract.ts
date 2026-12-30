/**
 * Frozen external interface contract for the tonacle verification harness.
 * Scenarios drive ONLY these surfaces. No internal module imports of the real vault.
 */

/** Closed domain set. Anything else must be rejected. */
export const CLOSED_DOMAINS = ["health", "finance", "home", "docs"] as const;
export type Domain = (typeof CLOSED_DOMAINS)[number];

/** Fixed aggregate response schema (MCP health aggregate_only). Exact key set. */
export const AGGREGATE_FIELDS = ["count", "avg", "bucket"] as const;
export type AggregateField = (typeof AGGREGATE_FIELDS)[number];

export type AggregatePayload = {
  count: number;
  avg: number;
  bucket: string;
};

/** Fixed state-count response schema. Exact key set. */
export const STATE_COUNT_FIELDS = ["value", "count", "bucket"] as const;
export type StateCountPayload = {
  value: string;
  count: number;
  bucket: string;
};

/** Server grid for anti-differentiation strides (must match product aggregate.ts). */
export const DEFAULT_MIN_BUCKET_SIZE = 5;

export function aggregateStride(policyMinBucket: number): number {
  const grid = DEFAULT_MIN_BUCKET_SIZE;
  return Math.ceil(Math.max(policyMinBucket, grid) / grid) * grid;
}

export function publishedPointCount(visible: number, policyMinBucket: number): number {
  const stride = aggregateStride(policyMinBucket);
  return Math.floor(visible / stride) * stride;
}

/** Mirrors product `stateWeekPublishableCounts` (B1 anti-differentiation). */
export type StateWeekPoint = {
  readonly value: string;
  readonly sensitivity: string;
};

export function stateWeekPublishableCounts(
  points: readonly StateWeekPoint[],
  policyMinBucket: number,
  publishSensitivities: readonly string[],
): Record<string, number> | null {
  const stride = aggregateStride(policyMinBucket);
  const byValue = new Map<string, Map<string, number>>();
  for (const point of points) {
    let bands = byValue.get(point.value);
    if (bands === undefined) {
      bands = new Map();
      byValue.set(point.value, bands);
    }
    bands.set(point.sensitivity, (bands.get(point.sensitivity) ?? 0) + 1);
  }
  for (const bands of byValue.values()) {
    let total = 0;
    for (const count of bands.values()) {
      total += count;
      if (count < stride) return null;
    }
    if (total < stride) return null;
  }
  const publish = new Set(publishSensitivities);
  const out: Record<string, number> = Object.create(null);
  let any = false;
  for (const [value, bands] of byValue) {
    let n = 0;
    for (const [sensitivity, count] of bands) {
      if (publish.has(sensitivity)) n += count;
    }
    if (n > 0) {
      out[value] = n;
      any = true;
    }
  }
  return any ? out : null;
}

/** Aggregate grain fixed at mint. `week` returns up to MAX_WEEK_BUCKETS closed ISO UTC weeks. */
export const AGGREGATE_GRANULARITIES = ["all", "week"] as const;
export type AggregateGranularity = (typeof AGGREGATE_GRANULARITIES)[number];
export const MAX_WEEK_BUCKETS = 52;
/** Must match product `MAX_ALLOWED_METRICS`. */
export const MAX_ALLOWED_METRICS = 32;
/** Audit `token_id` recorded for `admin import-csv`. */
export const IMPORT_AUDIT_TOKEN_ID = "admin:import-csv";
/** Audit `token_id` recorded for `admin import-apple-health`. */
export const APPLE_HEALTH_AUDIT_TOKEN_ID = "admin:import-apple-health";
/** Reserved vault source for Apple Health import (CSV / ingest / MQTT refuse it). */
export const RESERVED_APPLE_HEALTH_SOURCE = "apple-health";

/** Audit token_id prefixes for MQTT ingest rejects / allows / rate limits. */
export const MQTT_REJECT_AUDIT_PREFIX = "mqtt:reject:";
export const MQTT_ALLOW_AUDIT_PREFIX = "mqtt:allow:";
export const MQTT_RATE_LIMITED_AUDIT_PREFIX = "mqtt:rate_limited:";

/** HTTP `/ingest` conflict audit prefixes + in-memory rate limit (product ≡ harness). */
export const INGEST_CONFLICT_AUDIT_PREFIX = "ingest:conflict:";
export const INGEST_CONFLICT_RATE_LIMITED_AUDIT_PREFIX = "ingest:conflict_rate_limited:";
export const INGEST_CONFLICT_LIMIT = 10;
export const INGEST_CONFLICT_WINDOW_MS = 60 * 60 * 1000;

export function ingestConflictAuditId(tokenId: string): string {
  return `${INGEST_CONFLICT_AUDIT_PREFIX}${tokenId}`;
}

export function ingestConflictRateLimitedAuditId(
  domain: string,
  source: string,
  count: number,
): string {
  return `${INGEST_CONFLICT_RATE_LIMITED_AUDIT_PREFIX}${domain}:${source}:n=${count}`;
}

/**
 * Length-prefixed audit HMAC payload — must match product `auditChainPayload`.
 */
export function auditChainPayload(entry: {
  id: number;
  decision: string;
  token_id: string;
  ts: string;
  prev_hmac: string;
}): string {
  return [String(entry.id), entry.decision, entry.token_id, entry.ts, entry.prev_hmac]
    .map((field) => `${Buffer.byteLength(field, "utf8")}:${field}`)
    .join("|");
}

/**
 * Strict ISO-8601 instant with timezone → canonical UTC (`…sssZ`), or undefined.
 * Must match product `normalizeInstant` in `src/contracts/time.ts`.
 */
export function normalizeInstant(value: string): string | undefined {
  const m =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      value,
    );
  if (!m) return undefined;
  const local = Date.parse(`${m[1]}Z`);
  if (Number.isNaN(local) || new Date(local).toISOString().slice(0, 19) !== m[1]) {
    return undefined;
  }
  const utc = new Date(Date.parse(value)).toISOString();
  return /^\d{4}-/.test(utc) ? utc : undefined;
}

/** Opaque JSON-RPC error object (the `error` field). Byte-identical across denials. */
export const OPAQUE_PERMISSION_DENIED = {
  code: -32000,
  message: "PERMISSION_DENIED",
  data: { code: "PERMISSION_DENIED" },
} as const;

/** Frozen verify-audit success / failure shapes. */
export type AuditEntryView = {
  decision: "allow" | "deny";
  token_id: string;
  ts: string;
};

export type AuditVerifyOk = {
  ok: true;
  entries: AuditEntryView[];
  /** Present on the product binary; fixture vaults may omit it. */
  resets?: number;
};
export type AuditVerifyFail = { ok: false; reason: "chain_broken" };

/** Known heart_rate series for the positive witness (length = DEFAULT_MIN_BUCKET_SIZE). */
export const WITNESS_HEART_RATES = [60, 70, 80, 90, 100] as const;
export const WITNESS_EXPECTED_AGGREGATE: AggregatePayload = {
  count: 5,
  avg: 80,
  bucket: "all",
};

export type SlidingWeeksWindow = {
  kind: "sliding_weeks";
  weeks: number;
};

type McpTokenPolicyBase = {
  domains: Domain[];
  /** Non-empty kind allowlist — aligned with product McpPolicyGrammar.kinds. */
  kinds: Array<"metric" | "state">;
  /**
   * Allowlisted INPUT field paths of the kind schema (aggregatable / projectable).
   * NOT the fixed aggregate OUTPUT keys (`AGGREGATE_FIELDS`).
   */
  allowed_fields: string[];
  mode: "aggregate_only" | "filtered";
  min_bucket_size: number;
  expires_at: string;
  /** Required observation cap (B6 public-token proof uses `"public"`). */
  max_sensitivity: "public" | "internal" | "secret" | "top_secret";
  /** Non-empty metric allowlist; unknown metrics → opaque deny. */
  allowed_metrics: string[];
  /** Absolute lower bound on visible points (`ts >= not_before`). */
  not_before: string;
  /** Optional absolute exclusive upper bound (`ts < not_after`), Monday UTC midnight. */
  not_after?: string;
};

/** Absolute (non-sliding) policy — no `window` key. */
export type AbsoluteMcpTokenPolicy = McpTokenPolicyBase & {
  /** One token sees either the total or the weeks, never both. */
  granularity: AggregateGranularity;
  window?: never;
};

/** Sliding closed-week window — week granularity only. */
export type SlidingWeekMcpTokenPolicy = McpTokenPolicyBase & {
  granularity: "week";
  window: SlidingWeeksWindow;
};

export type McpTokenPolicy = AbsoluteMcpTokenPolicy | SlidingWeekMcpTokenPolicy;

export type IngestEvent = {
  domain: Domain;
  source: string;
  sensitivity: "public" | "internal" | "secret" | "top_secret";
  occurred_at: string;
  metrics?: Record<string, number>;
  raw_notes?: string;
  payload?: Record<string, unknown>;
};

/**
 * On-disk crypto (architecture decision):
 *   better-sqlite3-multiple-ciphers with pragma cipher='sqlcipher'
 *   Domain/audit keys (test harness may re-derive with the known test master):
 *     HKDF-SHA256(ikm=master_utf8, salt="tonacle-v1-salt", info=`tonacle-domain:${domain}`|tonacle-audit-hmac, length=32)
 *     applied as SQLCipher key: pragma key="x'<64-hex>'"
 *   Encrypted DB files MUST NOT start with the plaintext header "SQLite format 3\\0".
 */
export const CRYPTO = {
  cipher: "sqlcipher",
  hkdfSalt: "tonacle-v1-salt",
  domainInfo: (domain: string) => `tonacle-domain:${domain}`,
  auditInfo: "tonacle-audit-hmac",
} as const;

/**
 * CLI shape (single binary designated by TONACLE_BIN):
 *
 *   tonacle serve
 *     --data-dir <dir>
 *     --master-key-file <path> | --master-key-fd <n> | --master-key-stdin
 *     --http-bind 127.0.0.1 --http-port 0 [--public-port N] --ready-file <path>
 *   Forbidden: --master-key <value>, TONACLE_MASTER_KEY / MASTER_KEY env.
 *
 *   tonacle admin mint-mcp-token|rotate-token|revoke-token|mint-ingest-token|verify-audit|import-csv|import-apple-health|reset-audit
 *
 *   Audit tamper for B5 is performed by the harness via direct SQLCipher file access
 *   with the HKDF-derived audit key (test-only). No product admin mutate subcommand.
 *
 * HTTP: POST /ingest ; MCP Streamable HTTP /mcp
 * On-disk: health.db finance.db home.db docs.db audit.db
 */
export const DATA_FILES = {
  health: "health.db",
  finance: "finance.db",
  home: "home.db",
  docs: "docs.db",
  audit: "audit.db",
} as const;

export const CANARY_SECRET = "CANARY_SECRET_7f3a9c2e1b84d056";
export const CANARY_IBAN = "FR7630006000011234567890189";
export const CANARY_RAW_NOTES = `patient free-text containing ${CANARY_SECRET}`;
export const TEST_MASTER_PASSPHRASE = "test-master-passphrase-NOT-FOR-PRODUCTION";

export const HEALTH_TOOL = "health_aggregate";
export const FINANCE_TOOL = "finance_aggregate";
export const HOME_TOOL = "home_aggregate";

/**
 * Literal client-SDK prefix applied once when reconstructing McpError from a
 * wire denial. Not a regex — raw HTTP/SSE bodies must never be stripped.
 */
export const MCP_SDK_CLIENT_ERROR_PREFIX = "MCP error -32000: ";
