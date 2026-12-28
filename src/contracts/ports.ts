import type { AggregatePayload } from "./aggregate.js";
import type { AuditEntry, AuditEntryView } from "./audit.js";
import type { Domain } from "./domain.js";
import type { DomainDb } from "./domain-db.js";
import type { KeyProvider } from "./keys.js";
import type { McpPolicyGrammar } from "./policy.js";
import type { DomainRecord, Tombstone } from "./records.js";
import type { Sensitivity } from "./sensitivity.js";

export type { KeyProvider };

/** Per-domain encrypted storage. Obtains only branded handles for D. */
export interface DomainStoragePort<D extends Domain> {
  open(domain: D): Promise<DomainDb<D>>;
  insertRecord(db: DomainDb<D>, record: DomainRecord): Promise<void>;
  tombstone(db: DomainDb<D>, marker: Tombstone): Promise<void>;
  /** Physical DELETE of records is not part of this port. */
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

/** Audit writer — gateway only; append-only HMAC chain. */
export interface AuditWriterPort {
  append(entry: Omit<AuditEntry, "id" | "hmac" | "prev_hmac"> & {
    readonly decision: AuditEntry["decision"];
  }): Promise<AuditEntryView>;
}

export type IngestAccepted = {
  readonly ok: true;
  readonly record_id: string;
  readonly effective_sensitivity: Sensitivity;
};

export type IngestRejected = { readonly ok: false };

/**
 * Ingest port — no HTTP details. Sensitivity floor applied server-side.
 */
export interface IngestPort {
  ingest(input: {
    readonly domain: Domain;
    readonly source: string;
    readonly sensitivity: Sensitivity;
    readonly record: DomainRecord;
  }): Promise<IngestAccepted | IngestRejected>;
}

export type AggregateQuery = {
  readonly db: DomainDb<"health"> | DomainDb<"finance"> | DomainDb<"home"> | DomainDb<"docs">;
  readonly metric: string;
  readonly min_bucket_size: number;
};

export interface AggregatePort {
  aggregate(query: AggregateQuery): Promise<AggregatePayload | null>;
}
