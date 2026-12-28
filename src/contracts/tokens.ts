import { z } from "zod";
import { CLOSED_DOMAINS, type Domain } from "./domain.js";
import { RECORD_KINDS, type RecordKind } from "./records.js";
import type { NonEmpty } from "./policy.js";
import type { McpPolicyGrammar } from "./policy.js";
import { iso8601ExpiresAt } from "./time.js";

declare const mcpTokenBrand: unique symbol;
declare const ingestTokenBrand: unique symbol;
declare const requestIdBrand: unique symbol;
declare const verifiedTokenBrand: unique symbol;

/** Opaque per-request id — verification results are bound to exactly one. */
export type RequestId<Id extends string = string> = {
  readonly [requestIdBrand]: Id;
  readonly id: Id;
};

export function newRequestId<const Id extends string>(id: Id): RequestId<Id> {
  return { id } as RequestId<Id>;
}

/** MCP capability token — distinct from ingest at the type level. */
export type McpCapabilityToken = {
  readonly [mcpTokenBrand]: true;
  readonly kind: "mcp";
  readonly token_id: string;
  readonly token_hash: string;
  readonly policy: McpPolicyGrammar;
  readonly expires_at: string;
  readonly revoked: boolean;
};

/** Ingest token: bound to exactly one domain + one source. */
export type IngestCapabilityToken = {
  readonly [ingestTokenBrand]: true;
  readonly kind: "ingest";
  readonly token_id: string;
  readonly token_hash: string;
  readonly domain: Domain;
  readonly source: string;
  readonly allowed_kinds: NonEmpty<RecordKind>;
  readonly allowed_tags: readonly string[];
  readonly expires_at: string;
  readonly revoked: boolean;
};

export type CapabilityToken = McpCapabilityToken | IngestCapabilityToken;

/**
 * Result of a per-request verification. Bound to {@link RequestId}.
 * Cannot be reused across requests at the type level.
 */
export type VerifiedToken<
  T extends CapabilityToken = CapabilityToken,
  R extends RequestId = RequestId,
> = {
  readonly [verifiedTokenBrand]: true;
  readonly requestId: R;
  readonly token: T;
};

export const IngestCapabilityTokenSchema = z
  .object({
    kind: z.literal("ingest"),
    token_id: z.string().min(1),
    token_hash: z.string().min(1),
    domain: z.enum(CLOSED_DOMAINS),
    source: z.string().min(1),
    allowed_kinds: z.array(z.enum(RECORD_KINDS)).nonempty(),
    allowed_tags: z.array(z.string()),
    expires_at: iso8601ExpiresAt,
    revoked: z.boolean(),
  })
  .strict();

/**
 * Port for capability checks — no cache API.
 * Revocation and expires_at are verified on every request; results are
 * {@link VerifiedToken} values bound to that request's {@link RequestId}.
 */
export interface CapabilityTokenPort {
  verifyMcpToken<R extends RequestId>(
    rawToken: string,
    now: Date,
    requestId: R,
  ): Promise<VerifiedToken<McpCapabilityToken, R> | null>;

  verifyIngestToken<R extends RequestId>(
    rawToken: string,
    now: Date,
    requestId: R,
  ): Promise<VerifiedToken<IngestCapabilityToken, R> | null>;

  hashToken(rawToken: string): string;
}
