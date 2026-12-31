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
  assertImportSourceRejected,
  assertNoCsvLeak,
  csvLines,
  currentWeekCsvLines,
  importHealthCsv,
  mintWeekToken,
} from "./csv-week.js";

// Apple Health import
export {
  appleHealthXmlHeader,
  assertLastAppleHealthAuditDecision,
  assertAppleHealthDuplicates,
  assertAppleHealthImportConflict,
  assertAppleHealthImportFailed,
  assertAppleHealthImportRejected,
  assertPreNormalizationVaultRefused,
  assertAppleHealthImported,
  assertAppleHealthReplaced,
  assertAppleHealthReport,
  assertAppleHealthStaleSkipped,
  emptyExcludedDays,
  importAppleHealthExport,
  writeAppleHealthDailySteps,
  writeAppleHealthHeartRateConflict,
  writeAppleHealthRawXml,
  writeSyntheticAppleHealth,
  writeSyntheticAppleHealthDedupe,
} from "./apple-health.js";
export { plantNonCanonicalIngestToken, plantRawAppleHealthMetric } from "./health-disk.js";
export { verifyAudit } from "./cli.js";
export { APPLE_HEALTH_AUDIT_TOKEN_ID } from "./contract.js";

// Lifecycle
export {
  positiveWitnessHealthRead,
  withMcpSession,
  withOpenFd,
  withOpenMcp,
  assertServeLockUnavailable,
  assertServeRefusesToStart,
  withTempServer,
  withAuditWritesBlocked,
  withVaultSession,
  withWorkspace,
} from "./lifecycle.js";

// MQTT ingest bridge (scenario F)
export {
  delay,
  healthMqttConfig,
  HARNESS_MQTT_ALLOW_PREFIX,
  HARNESS_MQTT_RATE_LIMITED_PREFIX,
  HARNESS_MQTT_REJECT_PREFIX,
  HARNESS_MQTT_SOURCE,
  HARNESS_MQTT_SUB_ID,
  HARNESS_MQTT_TOPIC,
  mqttAllowAuditId,
  mqttRateLimitedAuditId,
  mqttRejectAuditId,
  publishMqttJson,
  publishMqttRaw,
  publishMqttRawBurst,
  publishMqttWitnessSeries,
  waitUntil,
  withMqttBroker,
  writeMqttConfigFile,
  writeMqttConfigSymlink,
} from "./mqtt-harness.js";
export type { HarnessMqttConfig } from "./mqtt-harness.js";
export { seedHomeStatePoints } from "./state-seed.js";
export { startServer, waitForServeExit } from "./server.js";
export {
  assertDataDirMode,
  assertNoVaultDatabases,
  createWorkspace,
  ensureEmptyDataDir,
  seedUnrelatedDataFile,
} from "./workspace.js";
export { connectMcp } from "./mcp.js";
export { clearReadyFile, dbByteLength } from "./disk.js";

// Calls
export {
  countServerStderrOccurrences,
  mintDomainIngestToken,
  mintHealthAggregateToken,
  restartVaultServer,
  waitForServerStderr,
} from "./session.js";
export { faketimeEnv, resolveLibfaketime } from "./faketime.js";
export { resolveTonacleBin, getRepoRoot } from "./bin.js";
export { callToolCaptured, listToolNames, rawOpaqueErrorCanonical } from "./mcp.js";
export { ingestEvent } from "./ingest.js";
export { assertMcpAuthorityTable, postWithAuthority } from "./http-authority.js";
export {
  assertBrokenAuditArchive,
  countDecisions,
  countTokenId,
  dropAuditInsertAbort,
  expectArchivedAuditChainInvalid,
  installAuditInsertAbort,
  listBrokenAuditArchives,
  mutateAuditViaFile,
  assertAuditResetArchiveFields,
  assertAuditResetMissingFields,
  breakAuditJournalFile,
  parseAuditResetPayload,
  replaceVaultDbWithSymlink,
  tamperBrokenAuditArchive,
} from "./audit.js";
export {
  mintIngestToken,
  mintMcpToken,
  revokeToken,
  rotateToken,
  runTonacle,
} from "./cli.js";
export type { CliResult } from "./cli.js";
export { dbPath, readDbBytes } from "./disk.js";

// Fixtures and contract constants
export {
  b4SmallBucketPolicy,
  b6PublicCappedPolicy,
  emptyDomainsPolicy,
  expiredHealthPolicy,
  financeEventWithIban,
  healthAggregatePolicy,
  soonMcpExpiresAt,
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
  HOME_TOOL,
  IMPORT_AUDIT_TOKEN_ID,
  INGEST_CONFLICT_LIMIT,
  OPAQUE_PERMISSION_DENIED,
  TEST_MASTER_PASSPHRASE,
  WITNESS_EXPECTED_AGGREGATE,
} from "./contract.js";
