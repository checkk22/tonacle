import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  RESERVED_APPLE_HEALTH_SOURCE,
  isReservedAppleHealthSource,
  normalizeSourceName,
} from "../contracts/apple-health-source.js";
import { CLOSED_DOMAINS } from "../contracts/domain.js";
import {
  MAX_MCP_TOKEN_TTL_MS,
  MCP_TOKEN_TTL_EXCEEDED,
  McpPolicySchema,
  type AggregateOnlyPolicy,
} from "../contracts/policy.js";
import {
  formatPolicyWidenDiff,
  policyWidenDiff,
  policyWidenDiffIsWidening,
  policyWidenDiffJson,
  type PolicyWidenDiff,
} from "../contracts/policy-widen.js";
import {
  isUtcMondayMidnight,
  iso8601ExpiresAt,
  nextUtcMondayMidnight,
  normalizeInstant,
} from "../contracts/time.js";
import {
  IngestCapabilityTokenSchema,
  type CapabilityToken,
  type CapabilityTokenPort,
  type IngestCapabilityToken,
  type McpCapabilityToken,
  type RequestId,
  type VerifiedToken,
} from "../contracts/tokens.js";
import type { SealedSqlCipherDb, TokenRow } from "../storage/sqlcipher.js";

const INGEST_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Refuse MCP mint/rotate when `expires_at` is more than 90 days after `now`. */
export function assertMcpTokenTtl(expiresAt: string, now: Date): void {
  const expiresMs = Date.parse(expiresAt);
  if (!(Number.isFinite(expiresMs) && expiresMs - now.getTime() <= MAX_MCP_TOKEN_TTL_MS)) {
    throw new Error(MCP_TOKEN_TTL_EXCEEDED);
  }
}

/** Audit id for a successful atomic rotate (links previous and next token ids). */
export function rotateAuditTokenId(
  fromId: string,
  toId: string,
  widen: PolicyWidenDiff | null = null,
): string {
  if (widen !== null && policyWidenDiffIsWidening(widen)) {
    return `admin:rotate-token:${JSON.stringify({
      from: fromId,
      to: toId,
      allow_widen: true,
      widen: policyWidenDiffJson(widen),
    })}`;
  }
  return `admin:rotate-token:${JSON.stringify({ from: fromId, to: toId })}`;
}

/** Only objects minted here by a live verification are accepted by the ports. */
const issued = new WeakSet<object>();

export function isBoundToRequest(
  verified: VerifiedToken | undefined,
  requestId: RequestId,
): boolean {
  return (
    verified !== undefined &&
    issued.has(verified) &&
    verified.requestId === requestId
  );
}

function mondayBoundHint(input: unknown, field: "not_before" | "not_after"): string | undefined {
  if (input === null || typeof input !== "object" || !(field in input)) {
    return undefined;
  }
  const raw = (input as Record<string, unknown>)[field];
  if (typeof raw !== "string") return undefined;
  const canonical = normalizeInstant(raw);
  if (canonical === undefined || isUtcMondayMidnight(canonical)) return undefined;
  return nextUtcMondayMidnight(canonical);
}

export function parseAggregatePolicy(input: unknown): AggregateOnlyPolicy {
  const parsed = McpPolicySchema.safeParse(input);
  if (!parsed.success) {
    const beforeHint = mondayBoundHint(input, "not_before");
    if (beforeHint !== undefined) {
      throw new Error(
        `invalid MCP policy: not_before must be Monday 00:00:00.000 UTC; use ${beforeHint}`,
      );
    }
    const afterHint = mondayBoundHint(input, "not_after");
    if (afterHint !== undefined) {
      throw new Error(
        `invalid MCP policy: not_after must be Monday 00:00:00.000 UTC; use ${afterHint}`,
      );
    }
    throw new Error("invalid MCP policy");
  }
  if (parsed.data.mode !== "aggregate_only") {
    throw new Error("filtered policy is not supported; use aggregate_only");
  }
  return parsed.data as unknown as AggregateOnlyPolicy;
}

const IngestGrantSchema = z
  .object({
    domain: z.enum(CLOSED_DOMAINS),
    source: z.string().min(1),
    allowed_kinds: z.tuple([z.literal("metric")]),
    allowed_tags: z.array(z.string()),
  })
  .strict();

const hashToken = (raw: string) => createHash("sha256").update(raw).digest("hex");

export type MintedToken = { token: string; token_id: string };

export type TokenService = CapabilityTokenPort & {
  mintMcp(policy: unknown): MintedToken;
  mintIngest(domain: string, source: string, expiresAt?: string): MintedToken;
  revoke(tokenId: string): void;
  /**
   * Mint a replacement MCP token and revoke `tokenId` in one control.db
   * transaction. `beforeCommit` runs inside that transaction (audit); if it
   * throws, both the insert and the revoke roll back.
   *
   * Expired source tokens may be rotated (renewal). Revoked tokens stay refused.
   * `allowWiden` is required when `policyWidenDiff` is non-empty.
   */
  rotateMcp(
    tokenId: string,
    policy: unknown,
    now: Date,
    beforeCommit: (fromId: string, toId: string, widen: PolicyWidenDiff | null) => void,
    allowWiden?: boolean,
  ): MintedToken;
  /** Attribution only, so a denied expired or revoked token is auditable. */
  auditIdOf(raw: string): string;
  /**
   * When `raw` is a live-hash MCP token that is expired and not revoked,
   * return its id and stored expiry; otherwise null.
   */
  expiredMcp(raw: string, now: Date): { token_id: string; expires_at: string } | null;
};

export function createTokenService(db: SealedSqlCipherDb): TokenService {
  const mintRow = (
    kind: TokenRow["kind"],
    grant: unknown,
    expires_at: string,
    now: Date,
  ): MintedToken => {
    const token = `tnc_${randomBytes(32).toString("base64url")}`;
    const token_id = randomUUID();
    db.insertToken({
      token_id,
      token_hash: hashToken(token),
      kind,
      grant_json: JSON.stringify(grant),
      expires_at,
      issued_at: now.toISOString(),
      revoked: 0,
    });
    return { token, token_id };
  };

  // Every call reads control.db, so revocation by another process applies at once.
  const verify = <T extends CapabilityToken, R extends RequestId>(
    kind: T["kind"],
    raw: string,
    now: Date,
    requestId: R,
    build: (base: object, grant: unknown) => T,
  ): VerifiedToken<T, R> | null => {
    const row = db.findTokenByHash(hashToken(raw));
    if (!row || row.kind !== kind || row.revoked !== 0) return null;
    if (!(now.getTime() < Date.parse(row.expires_at))) return null;
    const { token_id, token_hash, expires_at } = row;
    try {
      const token = build(
        { kind, token_id, token_hash, expires_at, revoked: false },
        JSON.parse(row.grant_json) as unknown,
      );
      const verified = Object.freeze({
        requestId,
        token: Object.freeze(token),
      }) as VerifiedToken<T, R>;
      issued.add(verified);
      return verified;
    } catch {
      // Invalid grant_json (including missing max_sensitivity) → null; caller audits deny.
      return null;
    }
  };

  return {
    hashToken,
    mintMcp(input) {
      const policy = parseAggregatePolicy(input);
      const now = new Date();
      assertMcpTokenTtl(policy.expires_at, now);
      return mintRow("mcp", policy, policy.expires_at, now);
    },
    mintIngest(domain, source, expiresAt) {
      const canonical = normalizeSourceName(source);
      if (canonical === undefined) {
        throw new Error("invalid ingest token parameters");
      }
      if (isReservedAppleHealthSource(canonical)) {
        throw new Error(`source "${RESERVED_APPLE_HEALTH_SOURCE}" is reserved`);
      }
      const grant = IngestGrantSchema.safeParse({
        domain,
        source: canonical,
        allowed_kinds: ["metric"],
        allowed_tags: [],
      });
      const now = new Date();
      const expiry = iso8601ExpiresAt.safeParse(
        expiresAt ?? new Date(now.getTime() + INGEST_TTL_MS).toISOString(),
      );
      if (!grant.success || !expiry.success) {
        throw new Error("invalid ingest token parameters");
      }
      return mintRow("ingest", grant.data, expiry.data, now);
    },
    revoke(tokenId) {
      if (!db.revokeToken(tokenId)) throw new Error("unknown token id");
    },
    rotateMcp(tokenId, input, now, beforeCommit, allowWiden = false) {
      const policy = parseAggregatePolicy(input);
      // Absolute 90-day ceiling — even with --allow-widen.
      assertMcpTokenTtl(policy.expires_at, now);
      const existing = db.findTokenById(tokenId);
      if (!existing || existing.kind !== "mcp") {
        throw new Error("unknown token id");
      }
      if (existing.revoked !== 0) {
        throw new Error("token is revoked");
      }
      // Expired tokens may still be rotated (renewal); revoked tokens may not.
      const previous = parseAggregatePolicy(JSON.parse(existing.grant_json) as unknown);
      const widen = policyWidenDiff(previous, policy, now, existing.issued_at);
      const widening = policyWidenDiffIsWidening(widen);
      if (widening) {
        if (!allowWiden) {
          throw new Error("rotate-token refuses to widen the policy; use --allow-widen");
        }
        // Print before minting so the new secret is never emitted first.
        process.stderr.write(`${formatPolicyWidenDiff(widen)}\n`);
      }
      const auditWiden = allowWiden && widening ? widen : null;
      const token = `tnc_${randomBytes(32).toString("base64url")}`;
      const token_id = randomUUID();
      db.transaction(() => {
        db.insertToken({
          token_id,
          token_hash: hashToken(token),
          kind: "mcp",
          grant_json: JSON.stringify(policy),
          expires_at: policy.expires_at,
          issued_at: now.toISOString(),
          revoked: 0,
        });
        if (!db.revokeToken(tokenId)) {
          throw new Error("unknown token id");
        }
        beforeCommit(tokenId, token_id, auditWiden);
      });
      return { token, token_id };
    },
    auditIdOf: (raw) => db.findTokenByHash(hashToken(raw))?.token_id ?? "unknown",
    expiredMcp(raw, now) {
      const row = db.findTokenByHash(hashToken(raw));
      if (!row || row.kind !== "mcp" || row.revoked !== 0) return null;
      if (now.getTime() < Date.parse(row.expires_at)) return null;
      return { token_id: row.token_id, expires_at: row.expires_at };
    },
    async verifyMcpToken(raw, now, requestId) {
      return verify(
        "mcp",
        raw,
        now,
        requestId,
        (base, grant) =>
          ({ ...base, policy: parseAggregatePolicy(grant) }) as McpCapabilityToken,
      );
    },
    async verifyIngestToken(raw, now, requestId) {
      return verify(
        "ingest",
        raw,
        now,
        requestId,
        (base, grant) =>
          IngestCapabilityTokenSchema.parse({
            ...IngestGrantSchema.parse(grant),
            ...base,
          }) as unknown as IngestCapabilityToken,
      );
    },
  };
}
