import type { AggregatePayload } from "./aggregate.js";
import type { AuditEntry, AuditEntryView } from "./audit.js";
import type { Domain } from "./domain.js";
import type { DomainDb } from "./domain-db.js";
import type { KeyProvider } from "./keys.js";
import type { McpPolicyGrammar } from "./policy.js";
import type { DomainRecord, Tombstone } from "./records.js";
import type {
  FlooredSensitivity,
} from "./sensitivity.js";
import type {
  IngestCapabilityToken,
  McpCapabilityToken,
  RequestId,
  VerifiedToken,
} from "./tokens.js";

export type { KeyProvider };

/** Per-domain encrypted storage. Obtains only branded handles for D. */
export interface DomainStoragePort<D extends Domain> {
  open(domain: D): Promise<DomainDb<D>>;
  insertRecord(db: DomainDb<D>, record: DomainRecord): Promise<void>;
  tombstone(db: DomainDb<D>, marker: Tombstone): Promise<void>;
}

export type PolicyEvaluationInput = {
  readonly policy: McpPolicyGrammar;
  readonly domain: Domain;
  readonly kind: string;
  readonly fieldPaths: readonly string[];
  readonly now: Date;
};

export type PolicyDecision =
  | { readonly allow: true; readonly mode: McpPolicyGrammar["mode"] }
  | { readonly allow: false };

export interface PolicyEvaluatorPort {
  evaluate(input: PolicyEvaluationInput): PolicyDecision;
}

export interface AuditWriterPort {
  append(entry: Omit<AuditEntry, "id" | "hmac" | "prev_hmac"> & {
    readonly decision: AuditEntry["decision"];
  }): Promise<AuditEntryView>;
}

export type IngestAccepted = {
  readonly ok: true;
  readonly record_id: string;
  readonly effective_sensitivity: FlooredSensitivity;
};

export type IngestRejected = { readonly ok: false };

/**
 * Ingest accepts only a floor-branded sensitivity + a VerifiedToken for this request.
 */
export interface IngestPort {
  ingest<R extends RequestId>(input: {
    readonly requestId: R;
    readonly verified: VerifiedToken<IngestCapabilityToken, R>;
    readonly domain: Domain;
    readonly source: string;
    readonly sensitivity: FlooredSensitivity;
    readonly record: DomainRecord;
  }): Promise<IngestAccepted | IngestRejected>;
}

/**
 * Aggregate query — VerifiedToken is bound to this request's RequestId end-to-end
 * (MCP gateway must verify per request; no cross-request reuse at the type level).
 */
export type AggregateQuery<R extends RequestId = RequestId> = {
  readonly requestId: R;
  readonly verified: VerifiedToken<McpCapabilityToken, R>;
  readonly db: DomainDb<"health"> | DomainDb<"finance"> | DomainDb<"home"> | DomainDb<"docs">;
  readonly metric: string;
  readonly min_bucket_size: number;
};

export interface AggregatePort {
  aggregate<R extends RequestId>(
    query: AggregateQuery<R>,
  ): Promise<AggregatePayload | null>;
}
