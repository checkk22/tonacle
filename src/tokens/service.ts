import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { CLOSED_DOMAINS, isDomain } from "../contracts/domain.js";
import {
  McpPolicySchema,
  type McpPolicyGrammar,
  type NonEmpty,
} from "../contracts/policy.js";
import { RECORD_KINDS, type RecordKind } from "../contracts/records.js";
import type {
  CapabilityTokenPort,
  IngestCapabilityToken,
  McpCapabilityToken,
  RequestId,
  VerifiedToken,
} from "../contracts/tokens.js";
import type { SealedSqlCipherDb } from "../storage/sqlcipher.js";

function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function mintRaw(prefix: string): { token: string; token_id: string } {
  const token_id = `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const token = `${prefix}_${randomBytes(32).toString("hex")}`;
  return { token, token_id };
}

function parseMcpPolicy(json: string): McpPolicyGrammar | null {
  const parsed = McpPolicySchema.safeParse(JSON.parse(json) as unknown);
  if (!parsed.success) return null;
  if (parsed.data.mode !== "aggregate_only") return null;
  return parsed.data as unknown as McpPolicyGrammar;
}

export function createCapabilityTokenPort(
  controlDb: SealedSqlCipherDb,
): CapabilityTokenPort {
  return {
    hashToken,
    async verifyMcpToken<R extends RequestId>(
      rawToken: string,
      now: Date,
      requestId: R,
    ): Promise<VerifiedToken<McpCapabilityToken, R> | null> {
      const row = controlDb.getTokenByHash(hashToken(rawToken));
      if (!row || row.kind !== "mcp") return null;
      if (row.revoked !== 0) return null;
      if (Date.parse(row.expires_at) < now.getTime()) return null;
      if (!row.policy_json) return null;
      const policy = parseMcpPolicy(row.policy_json);
      if (!policy) return null;
      const token = {
        kind: "mcp" as const,
        token_id: row.token_id,
        token_hash: row.token_hash,
        policy,
        expires_at: row.expires_at,
        revoked: false,
      } as unknown as McpCapabilityToken;
      return { requestId, token } as VerifiedToken<McpCapabilityToken, R>;
    },
    async verifyIngestToken<R extends RequestId>(
      rawToken: string,
      now: Date,
      requestId: R,
    ): Promise<VerifiedToken<IngestCapabilityToken, R> | null> {
      const row = controlDb.getTokenByHash(hashToken(rawToken));
      if (!row || row.kind !== "ingest") return null;
      if (row.revoked !== 0) return null;
      if (Date.parse(row.expires_at) < now.getTime()) return null;
      if (!row.domain || !isDomain(row.domain) || !row.source) return null;
      const kindsUnknown = JSON.parse(row.allowed_kinds_json ?? "[]") as unknown;
      if (!Array.isArray(kindsUnknown) || kindsUnknown.length === 0) return null;
      const kinds = kindsUnknown as unknown as NonEmpty<RecordKind>;
      const token = {
        kind: "ingest" as const,
        token_id: row.token_id,
        token_hash: row.token_hash,
        domain: row.domain,
        source: row.source,
        allowed_kinds: kinds,
        allowed_tags: [] as const,
        expires_at: row.expires_at,
        revoked: false,
      } as unknown as IngestCapabilityToken;
      return { requestId, token } as VerifiedToken<IngestCapabilityToken, R>;
    },
  };
}

export type MintMcpResult = { token: string; token_id: string };

/** Mint MCP token — rejects `filtered` and invalid policies at creation. */
export function mintMcpToken(
  controlDb: SealedSqlCipherDb,
  policyFile: string,
): MintMcpResult {
  const raw = JSON.parse(readFileSync(policyFile, "utf8")) as unknown;
  const parsed = McpPolicySchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`invalid MCP policy: ${parsed.error.message}`);
  }
  if (parsed.data.mode !== "aggregate_only") {
    throw new Error("filtered policy is refused at token creation");
  }
  const { token, token_id } = mintRaw("mcp");
  const expires_at = parsed.data.expires_at;
  controlDb.insertToken({
    token_id,
    token_hash: hashToken(token),
    kind: "mcp",
    policy_json: JSON.stringify(parsed.data),
    domain: null,
    source: null,
    allowed_kinds_json: null,
    expires_at,
    revoked: 0,
    created_at: new Date().toISOString(),
  });
  return { token, token_id };
}

export function mintIngestToken(
  controlDb: SealedSqlCipherDb,
  domain: string,
  source: string,
): MintMcpResult {
  if (!(CLOSED_DOMAINS as readonly string[]).includes(domain) || !isDomain(domain)) {
    throw new Error(`invalid domain ${domain}`);
  }
  if (!source) throw new Error("source required");
  const { token, token_id } = mintRaw("ingest");
  const expires_at = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
  controlDb.insertToken({
    token_id,
    token_hash: hashToken(token),
    kind: "ingest",
    policy_json: null,
    domain,
    source,
    allowed_kinds_json: JSON.stringify([...RECORD_KINDS]),
    expires_at,
    revoked: 0,
    created_at: new Date().toISOString(),
  });
  return { token, token_id };
}

export function revokeToken(
  controlDb: SealedSqlCipherDb,
  tokenId: string,
): void {
  controlDb.setTokenRevoked(tokenId);
}

export { hashToken };
