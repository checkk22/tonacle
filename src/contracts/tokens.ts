import { z } from "zod";
import { CLOSED_DOMAINS, type Domain } from "./domain.js";
import { RECORD_KINDS, type RecordKind } from "./records.js";
import type { NonEmpty } from "./policy.js";
import type { McpPolicyGrammar } from "./policy.js";

declare const mcpTokenBrand: unique symbol;
declare const ingestTokenBrand: unique symbol;

/** MCP capability token — distinct from ingest at the type level. */
export type McpCapabilityToken = {
  readonly [mcpTokenBrand]: true;
  readonly kind: "mcp";
  readonly token_id: string;
  /** SHA-256 (or stronger) hash of the raw secret — never store plaintext. */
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

export const IngestCapabilityTokenSchema = z.object({
  kind: z.literal("ingest"),
  token_id: z.string().min(1),
  token_hash: z.string().min(1),
  domain: z.enum(CLOSED_DOMAINS),
  source: z.string().min(1),
  allowed_kinds: z.array(z.enum(RECORD_KINDS)).nonempty(),
  allowed_tags: z.array(z.string()),
  expires_at: z.string().min(1),
  revoked: z.boolean(),
});

/**
 * Port for capability checks.
 *
 * INVARIANT: revocation and `expires_at` are verified on every request.
 * Implementations MUST NOT cache allow/deny decisions across requests.
 */
export interface CapabilityTokenPort {
  /**
   * @remarks No cache — always re-read revocation + expiry from storage.
   */
  verifyMcpToken(rawToken: string, now: Date): Promise<McpCapabilityToken | null>;
  /**
   * @remarks No cache — always re-read revocation + expiry from storage.
   */
  verifyIngestToken(
    rawToken: string,
    now: Date,
  ): Promise<IngestCapabilityToken | null>;
  hashToken(rawToken: string): string;
}
