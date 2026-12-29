/**
 * Unique public entry for harness/scenarios.
 * Scenarios must not import vitest, node:assert, or any other harness/lib module.
 */
import { describe } from "vitest";

export { describe };
export { scenarioTest } from "./scenario-test.js";

export {
  assertCallOk,
  expectOpaqueDenial,
} from "./expect-opaque-denial.js";
export type { McpCapturedCall } from "./expect-opaque-denial.js";

export {
  assertDefined,
  assertEmpty,
  assertEndsWith,
  assertEqual,
  assertFalse,
  assertGreaterThan,
  assertGreaterThanOrEqual,
  assertIncludes,
  assertLessThan,
  assertNotEqual,
  assertNotIncludes,
  assertOneOf,
  assertTrue,
  assertTypeof,
} from "./scenario-assert.js";

export {
  withMcpSession,
  withOpenFd,
  withOpenMcp,
  withTempServer,
  withVaultSession,
  withWorkspace,
} from "./lifecycle.js";

export {
  mintDomainIngestToken,
  mintHealthAggregateToken,
  positiveWitnessHealthRead,
} from "./session.js";
export type { VaultSession } from "./session.js";

export { callToolCaptured, listToolNames, rawOpaqueErrorCanonical } from "./mcp.js";
export type { McpSession } from "./mcp.js";

export { ingestEvent } from "./ingest.js";
export type { IngestResponse } from "./ingest.js";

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
  OPAQUE_PERMISSION_DENIED,
  TEST_MASTER_PASSPHRASE,
  WITNESS_EXPECTED_AGGREGATE,
} from "./contract.js";

export { assertNoCanaryLeaks } from "./canary.js";
export { assertExactAggregate, parseAggregatePayload } from "./aggregate.js";
export {
  countDecisions,
  expectAuditChainInvalid,
  expectAuditChainValid,
  mutateAuditViaFile,
} from "./audit.js";
export { mintMcpToken, revokeToken, runTonacle } from "./cli.js";
export {
  assertCannotOpenPlain,
  assertFileLacksAscii,
  dbPath,
  readDbBytes,
  walkFiles,
} from "./disk.js";
export {
  assertDistinctDomainKeys,
  assertEncryptedAtRest,
} from "./crypto-probe.js";
