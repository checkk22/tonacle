/**
 * Frozen external interface contract for the tonacle verification harness.
 * Scenarios drive ONLY these surfaces. No internal module imports.
 */

/** Closed domain set. Anything else must be rejected. */
export const CLOSED_DOMAINS = ["health", "finance", "home", "docs"] as const;
export type Domain = (typeof CLOSED_DOMAINS)[number];

/** Fixed aggregate response schema (MCP health aggregate_only). */
export const AGGREGATE_FIELDS = ["count", "avg", "min", "max", "bucket"] as const;
export type AggregateField = (typeof AGGREGATE_FIELDS)[number];

export type AggregatePayload = {
  count: number;
  avg: number;
  min: number;
  max: number;
  bucket: string;
};

/** Opaque JSON-RPC error envelope required for every denial path (byte-identical). */
export const OPAQUE_PERMISSION_DENIED = {
  code: -32000,
  message: "PERMISSION_DENIED",
  data: { code: "PERMISSION_DENIED" },
} as const;

export type McpTokenPolicy = {
  domains: Domain[];
  allowed_fields: string[];
  mode: "aggregate_only" | "filtered";
  min_bucket_size: number;
  expires_at: string;
};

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
 * CLI shape (single binary designated by TONACLE_BIN):
 *
 *   tonacle serve
 *     --data-dir <dir>
 *     --master-key-file <path>   |  --master-key-fd <n>  |  master key on stdin with --master-key-stdin
 *     --http-host 127.0.0.1
 *     --http-port 0
 *     --ready-file <path>        # writes {"port":N,"baseUrl":"http://127.0.0.1:N"}
 *
 *   Master key MUST NOT appear in argv values beyond the file/fd flag names, nor via .env.
 *
 *   tonacle admin mint-mcp-token
 *     --data-dir --master-key-file --policy-file --json
 *
 *   tonacle admin revoke-token
 *     --data-dir --master-key-file --token-id --json
 *
 *   tonacle admin mint-ingest-token
 *     --data-dir --master-key-file --domain <Domain> --source <id> --json
 *
 *   tonacle admin verify-audit
 *     --data-dir --master-key-file --json
 *
 * HTTP:
 *   POST {baseUrl}/ingest  Authorization: Bearer <ingest-token>
 *   MCP streamable HTTP at {baseUrl}/mcp with Authorization: Bearer <mcp-token>
 *
 * On-disk (relative to data-dir): health.db, finance.db, home.db, docs.db, audit.db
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

export const DEFAULT_MIN_BUCKET_SIZE = 5;
