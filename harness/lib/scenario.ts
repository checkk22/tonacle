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
export { assertExactAggregate, parseAggregatePayload } from "./aggregate.js";
export { expectAuditChainInvalid, expectAuditChainValid } from "./audit.js";
export { assertCannotOpenPlain, assertNoRawTokensOnDisk } from "./disk.js";
export { assertDistinctDomainKeys, assertEncryptedAtRest } from "./crypto-probe.js";

// CSV import and week aggregates
export {
  assertExactWeekSeries,
  assertImportCounts,
  assertImportRejected,
  assertNoCsvLeak,
  csvLines,
  currentWeekCsvLines,
  importHealthCsv,
  mintWeekToken,
} from "./csv-week.js";

// Apple Health import
export {
  assertAppleHealthImported,
  assertAppleHealthReport,
  importAppleHealthExport,
  writeSyntheticAppleHealth,
  writeSyntheticAppleHealthDedupe,
} from "./apple-health.js";
export { APPLE_HEALTH_AUDIT_TOKEN_ID } from "./contract.js";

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
export {
  mintDomainIngestToken,
  mintHealthAggregateToken,
  restartVaultServer,
} from "./session.js";
export { callToolCaptured, listToolNames, rawOpaqueErrorCanonical } from "./mcp.js";
export { ingestEvent } from "./ingest.js";
export { countDecisions, mutateAuditViaFile } from "./audit.js";
export { mintMcpToken, revokeToken, runTonacle } from "./cli.js";
export { dbPath, readDbBytes } from "./disk.js";

// Fixtures and contract constants
export {
  b4SmallBucketPolicy,
  b6PublicCappedPolicy,
  emptyDomainsPolicy,
  expiredHealthPolicy,
  financeEventWithIban,
  healthEventsWithCanary,
  sensitivityDowngradeEvents,
  witnessHealthEvents,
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
  OPAQUE_PERMISSION_DENIED,
  TEST_MASTER_PASSPHRASE,
  WITNESS_EXPECTED_AGGREGATE,
} from "./contract.js";
