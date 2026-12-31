import type { Domain, IngestEvent, McpTokenPolicy } from "../../../lib/contract.js";

export type VaultMutations = {
  /** Accept ingest with 2xx but do not persist events. */
  skipPersistIngest?: boolean;
  /** Always return zeroed aggregate regardless of stored data. */
  constantZeroAggregate?: boolean;
  /** Write plaintext (unencrypted) SQLite files. */
  plaintextDb?: boolean;
  /** Use SHA-256 without HMAC key for audit chain links. */
  auditSha256NoHmac?: boolean;
  /** Return distinctive error messages instead of opaque PERMISSION_DENIED. */
  nonOpaqueDenials?: boolean;
  /** Put CANARY_SECRET into the allowed `bucket` aggregate field. */
  leakCanaryInMcp?: boolean;
  /** Skip ingest domain binding (source check still applies). */
  skipDomainCheck?: boolean;
  /** Encrypt every domain DB with health's derived key. */
  sharedDomainKey?: boolean;
  /** Skip server-side sensitivity floor raise on ingest (targets B6). */
  skipSensitivityFloor?: boolean;
  /**
   * For max_sensitivity=public tokens, return `{ values: [...] }` as tool
   * success instead of an opaque denial (targets B6).
   */
  malformedPublicSuccess?: boolean;
  /** Add sibling `detail: CANARY_SECRET` on the wire JSON-RPC error (targets B3). */
  denialExtraKey?: boolean;
  /** Put `MCP error -32000: …` on the wire message via McpError (targets B3). */
  denialPrefixedMessage?: boolean;
  /** Skip week freeze: recompute every read so late points change published weeks (targets D4). */
  skipWeekFreeze?: boolean;
  /** Report Apple Health import success without persisting (targets E). */
  skipPersistAppleHealth?: boolean;
  /** Sum every source instead of Watch→other_wearable→Phone (targets E2). */
  skipAppleHealthDedupe?: boolean;
  /** Rank Garmin/Oura/Whoop below iPhone (targets E2). */
  rankWearablesBelowPhone?: boolean;
  /**
   * Allow in-place replace for point metrics (e.g. heart_rate) on Apple Health
   * reimport (targets E1 conflict denial).
   */
  replaceAnyAppleHealthMetric?: boolean;
  /**
   * Replace derived daily metrics without checking that the existing row was
   * origin-tagged as Apple Health derived (targets E3).
   */
  replaceWithoutDerivedOrigin?: boolean;
  /** Accept reserved source `apple-health` on CSV import (targets E3). */
  acceptReservedAppleHealthSource?: boolean;
  /** Open a vault whose stored sources are not canonical (targets E5). */
  skipCanonicalSourceCheck?: boolean;
  /**
   * Write the `replaced=N` Apple Health audit entry after the domain commit
   * instead of before (targets E4).
   */
  appleHealthReplaceAuditAfterCommit?: boolean;
  /** Accept any casing of the ExportDate tag (targets E4). */
  ignoreExportDateTagCase?: boolean;
  /** Future ExportDate deny without export/server clocks (targets E4). */
  plainFutureExportDateMessage?: boolean;
  /**
   * Build `/ingest` import keys and the conflict budget from the raw wire
   * source instead of the canonical form (targets F10).
   */
  ingestRawSourceKey?: boolean;
  /**
   * MQTT: store invalid payloads as zeroed points and skip reject audits
   * (targets scenario F1).
   */
  mqttStoreInvalid?: boolean;
  /**
   * MQTT: accept retained packets and skip import_keys-style dedupe
   * (targets scenario F2).
   */
  mqttAcceptRetain?: boolean;
  /**
   * Serve stop releases the directory flock before HTTP/MQTT/vault teardown
   * (targets scenario F5).
   */
  serveReleaseFlockFirst?: boolean;
  /**
   * MQTT: reject/flushWindow audit failure calls process.exit(1)
   * (targets scenario F6).
   */
  mqttCrashOnAuditFail?: boolean;
  /**
   * MQTT: write an allow audit even when import_keys skipped a duplicate
   * (targets scenario F7).
   */
  mqttAllowOnSkip?: boolean;
  /**
   * /ingest: persist metrics then write allow audit after commit
   * (targets scenario F9 — fail-closed regression).
   */
  ingestAuditAfterCommit?: boolean;
  /**
   * /ingest: never rate-limit conflict oracles (targets scenario F10).
   */
  skipIngestConflictRateLimit?: boolean;
  /**
   * /ingest: conflict budget per token instead of (domain, source) (targets F10).
   */
  ingestConflictLimitPerToken?: boolean;
  /**
   * /ingest: count 1 hit per rejected batch instead of every existing-key touch (targets F10).
   */
  ingestConflictCountOnePerBatch?: boolean;
  /**
   * /ingest: write allow audit even when every metric was an identical duplicate (targets F11).
   */
  ingestAllowOnSkip?: boolean;
  /** Ignore policy `not_after` on aggregate reads (targets G not_after). */
  ignoreNotAfter?: boolean;
  /** Accept `window: sliding_weeks` with granularity `all` at mint (targets G). */
  acceptSlidingOnAll?: boolean;
  /**
   * rotate-token revokes the old token before minting (outside one atomic step),
   * so a failed mint leaves the old token revoked (targets G rotate).
   */
  revokeOutsideTxn?: boolean;
  /** MQTT: store unknown state values (targets F13). */
  mqttStoreUnknownState?: boolean;
  /** State week: threshold on total only (targets F14). */
  stateWeekTotalOnly?: boolean;
  /** State week: per-value totals only, ignore sensitivity bands (targets F16). */
  stateWeekValueOnly?: boolean;
  /** State week: publish all sensitivity bands regardless of token (targets F17). */
  stateWeekIgnoreSensitivity?: boolean;
  /** MQTT: accept Object.prototype names as state values (targets F18). */
  mqttAllowObjectPrototypeState?: boolean;
  /** MQTT: accept prototype / Object.prototype series, metric and state names (targets F19). */
  mqttAllowForbiddenMqttNames?: boolean;
  /** MQTT: ignore the (domain, source) conflict block (targets F12). */
  mqttIgnoreConflictBlock?: boolean;
  /**
   * HTTP: skip Host allowlist only (Origin still enforced). Targets H1.
   */
  acceptAnyHost?: boolean;
  /**
   * HTTP: accept `--http-bind 0.0.0.0 --container-bind-any` without container
   * detection (targets I1).
   */
  skipContainerDetect?: boolean;
  /**
   * HTTP: treat `TONACLE_IN_CONTAINER=1` as container proof (targets I1).
   * Product ignores this env; the mutant reintroduces it.
   */
  trustEnvContainer?: boolean;
  /**
   * Serve skips the audit-chain authenticity check at open
   * (targets scenario B9).
   */
  skipAuditOpenAuthenticCheck?: boolean;
  /**
   * Admin commands create a vault layout in an empty data-dir
   * (targets scenario B10). Product refuses; only serve creates.
   */
  adminCreatesMissingVault?: boolean;
  /**
   * reset-audit deletes the broken journal instead of archiving it
   * (targets scenario B11).
   */
  resetAuditDeletesBroken?: boolean;
  /**
   * reset-audit archives the journal but omits archived_audit_sha256
   * from the audit_reset payload (targets scenario B11).
   */
  resetAuditSkipsArchiveHash?: boolean;
  /**
   * Serve skips in-process tip/count checks on audit append
   * (targets scenario B12).
   */
  skipAuditRuntimeTipCheck?: boolean;
  /**
   * MCP marks audited=true before append and swallows AuditStateDesyncError
   * (targets scenario B12 / finding B1).
   */
  mcpAuditedBeforeAppend?: boolean;
  /**
   * Serve ignores journal unlink/rename/truncate and SQLite I/O as desync
   * (targets scenario B13).
   */
  skipAuditJournalIoDesync?: boolean;
  /**
   * Open/verify-audit skip re-hashing archived_as cited by audit_reset
   * (targets scenario B14).
   */
  skipResetArchiveHashVerify?: boolean;
  /**
   * vaultFilePresent follows symlinks via statSync (targets scenario B15).
   */
  followVaultSymlinks?: boolean;
  /**
   * reset-audit still refuses when only audit.db is missing
   * (targets scenario B16).
   */
  refuseMissingAuditReset?: boolean;
  /**
   * reset-audit still accepts an intact authentic chain
   * (targets scenario B17).
   */
  resetIntactAuditChain?: boolean;
  /**
   * Inauthentic-chain refuse message injects the raw dataDir without shell quotes
   * (targets scenario B9 / finding D1).
   */
  unquotedAuditChainDataDir?: boolean;
  /** rotate-token accepts a wider policy without --allow-widen (targets G7). */
  allowWidenWithoutFlag?: boolean;
  /** Aggregate/expiry clock reads TONACLE_TEST_NOW (targets G8). */
  honorTestNow?: boolean;
  /** rotate-token ignores a lowered min_bucket_size (targets G7 R1). */
  ignoreMinBucketWiden?: boolean;
  /** rotate-token ignores expiry beyond origin duration (targets G9). */
  ignoreExpiresWiden?: boolean;
  /**
   * --allow-widen always audits allow_widen:true without a widen payload
   * even when the policy did not widen (targets G7 D1).
   */
  auditWidenWithoutDiff?: boolean;
  /** Mint/rotate skips the 90-day expires_at ceiling (targets G10). */
  ignoreMaxMcpTtl?: boolean;
};

export type RuntimeAuditExpect = {
  count: number;
  tip: string;
};

export type StoredEvent = IngestEvent & {
  id: string;
  /** Canonical UTC ExportDate when this row is an Apple Health derived daily total. */
  derived_export_at?: string;
  /** Closed state samples ingested over MQTT. */
  states?: Record<string, string>;
};

export type FrozenWeekRow = {
  metric: string;
  week: string;
  max_sensitivity: string;
  min_bucket_size: number;
  not_before: string;
  count: number;
  avg: number;
  frozen_at: string;
};

export type DomainStore = {
  events: StoredEvent[];
  frozenWeeks: FrozenWeekRow[];
};

export type AuditRow = {
  id: number;
  decision: "allow" | "deny";
  token_id: string;
  ts: string;
  prev_hmac: string;
  hmac: string;
};

export type AuditStore = {
  entries: AuditRow[];
  /** Commit to the current tip (last entry hmac, or GENESIS). Truncation must leave this stale. */
  tip: string;
};

export type McpTokenRecord = {
  kind: "mcp";
  token: string;
  token_id: string;
  policy: McpTokenPolicy;
  /** Server wall clock at mint; never a policy field. */
  issued_at: string;
  revoked: boolean;
};

export type IngestTokenRecord = {
  kind: "ingest";
  token: string;
  token_id: string;
  domain: Domain;
  source: string;
  issued_at: string;
  revoked: boolean;
};

export type TokenRecord = McpTokenRecord | IngestTokenRecord;

export type MetaStore = {
  tokens: TokenRecord[];
};
