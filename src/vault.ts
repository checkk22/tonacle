import { mkdirSync } from "node:fs";
import path from "node:path";
import { CONTROL_DB_FILE } from "./contracts/keys.js";
import { DATA_FILES } from "./contracts/domain.js";
import { createAuditWriter, verifyAuditChain } from "./audit/service.js";
import { createAggregatePort } from "./aggregate/service.js";
import { createIngestPort } from "./ingest/service.js";
import { createPolicyEvaluator } from "./policy/evaluate.js";
import {
  applyAuditMigration,
  applyControlMigration,
} from "./storage/migrate.js";
import {
  createDomainStorage,
  openDomainStore,
  type DomainStore,
} from "./storage/domain-store.js";
import {
  deriveAuditChainHmacKey,
  deriveAuditKey,
  deriveControlKey,
  openSqlCipher,
  type SealedSqlCipherDb,
} from "./storage/sqlcipher.js";
import {
  createCapabilityTokenPort,
  mintIngestToken,
  mintMcpToken,
  revokeToken,
} from "./tokens/service.js";
import type { AggregatePort } from "./contracts/ports.js";
import type { AuditWriterPort } from "./contracts/ports.js";
import type { CapabilityTokenPort } from "./contracts/tokens.js";
import type { IngestPort } from "./contracts/ports.js";
import type { PolicyEvaluatorPort } from "./contracts/ports.js";
import type { AuditVerifyFail, AuditVerifyOk } from "./contracts/audit.js";

export type Vault = {
  dataDir: string;
  domains: DomainStore;
  controlDb: SealedSqlCipherDb;
  auditDb: SealedSqlCipherDb;
  chainHmacKey: Buffer;
  tokens: CapabilityTokenPort;
  policy: PolicyEvaluatorPort;
  audit: AuditWriterPort;
  ingest: IngestPort;
  aggregate: AggregatePort;
  mintMcp: (policyFile: string) => { token: string; token_id: string };
  mintIngest: (
    domain: string,
    source: string,
  ) => { token: string; token_id: string };
  revoke: (tokenId: string) => void;
  verifyAudit: () => AuditVerifyOk | AuditVerifyFail;
  close: () => void;
};

export function openVault(dataDir: string, master: Uint8Array): Vault {
  mkdirSync(dataDir, { recursive: true });

  const domains = openDomainStore(dataDir, master);
  const storage = createDomainStorage(domains);
  void storage;

  const controlDb = openSqlCipher(
    path.join(dataDir, CONTROL_DB_FILE),
    deriveControlKey(master),
  );
  applyControlMigration(controlDb);

  const auditDb = openSqlCipher(
    path.join(dataDir, DATA_FILES.audit),
    deriveAuditKey(master),
  );
  applyAuditMigration(auditDb);
  if (!auditDb.getAuditTip()) {
    auditDb.setAuditTip("GENESIS");
  }

  const chainHmacKey = deriveAuditChainHmacKey(master);
  const tokens = createCapabilityTokenPort(controlDb);
  const policy = createPolicyEvaluator();
  const audit = createAuditWriter(auditDb, chainHmacKey);
  const ingest = createIngestPort(domains, audit);
  const aggregate = createAggregatePort(domains);

  return {
    dataDir,
    domains,
    controlDb,
    auditDb,
    chainHmacKey,
    tokens,
    policy,
    audit,
    ingest,
    aggregate,
    mintMcp: (policyFile) => mintMcpToken(controlDb, policyFile),
    mintIngest: (domain, source) => mintIngestToken(controlDb, domain, source),
    revoke: (tokenId) => revokeToken(controlDb, tokenId),
    verifyAudit: () => verifyAuditChain(auditDb, chainHmacKey),
    close: () => {
      domains.closeAll();
      controlDb.close();
      auditDb.close();
    },
  };
}
