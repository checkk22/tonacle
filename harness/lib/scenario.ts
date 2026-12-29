/**
 * Unique public entry for harness/scenarios.
 * Scenarios must not import vitest, node:assert, or any other harness/lib module.
 */

// Runner
export { describe, scenarioTest } from "./scenario-test.js";

// Assertions: each one throws on failure and none returns a boolean.
export { assertCallOk, expectOpaqueDenial } from "./expect-opaque-denial.js";
export {
  assertAtLeast,
  assertDefined,
  assertEqual,
  assertExcludes,
  assertIncludes,
  assertLessThan,
  assertNotEqual,
} from "./scenario-assert.js";
export { assertNoCanaryLeaks } from "./canary.js";
export {
  assertExactAggregate,
  assertExactWeekSeries,
  parseAggregatePayload,
  parseWeekAggregateSeries,
} from "./aggregate.js";
export { expectAuditChainInvalid, expectAuditChainValid } from "./audit.js";
export { assertCannotOpenPlain, assertNoRawTokensOnDisk } from "./disk.js";
export { assertDistinctDomainKeys, assertEncryptedAtRest } from "./crypto-probe.js";

// Lifecycle
export {
  positiveWitnessHealthRead,
  withMcpSession,
  withOpenFd,
  withOpenMcp,
  withTempServer,
  withVaultSession,
  withWorkspace,
} from "./lifecycle.js";

// Calls
export { mintDomainIngestToken, mintHealthAggregateToken } from "./session.js";
export { callToolCaptured, listToolNames, rawOpaqueErrorCanonical } from "./mcp.js";
export { ingestEvent } from "./ingest.js";
export { countDecisions, mutateAuditViaFile } from "./audit.js";
export { importCsv, mintMcpToken, revokeToken, runTonacle, verifyAudit } from "./cli.js";
export { dbPath, readDbBytes } from "./disk.js";

// Fixtures and contract constants
export {
  b4SmallBucketPolicy,
  b6PublicCappedPolicy,
  currentWeekHeartRateRows,
  emptyDomainsPolicy,
  expiredHealthPolicy,
  financeEventWithIban,
  healthEventsWithCanary,
  sensitivityDowngradeEvents,
  witnessHealthEvents,
  writeCsvFile,
  writeMetricCsv,
  writePolicyFile,
} from "./fixtures.js";
export {
  CANARY_IBAN,
  CANARY_RAW_NOTES,
  CANARY_SECRET,
  DEFAULT_MIN_BUCKET_SIZE,
  FINANCE_TOOL,
  HEALTH_TOOL,
  IMPORT_AUDIT_TOKEN_ID,
  MAX_WEEK_BUCKETS,
  OPAQUE_PERMISSION_DENIED,
  TEST_MASTER_PASSPHRASE,
  WITNESS_EXPECTED_AGGREGATE,
  isoWeekUtc,
} from "./contract.js";
