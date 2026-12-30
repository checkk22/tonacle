import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  RESERVED_APPLE_HEALTH_SOURCE,
  isReservedAppleHealthSource,
} from "../contracts/apple-health-source.js";
import { CLOSED_DOMAINS } from "../contracts/domain.js";
import { McpPolicySchema, type AggregateOnlyPolicy } from "../contracts/policy.js";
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

function notBeforeHint(input: unknown): string | undefined {
  if (input === null || typeof input !== "object" || !("not_before" in input)) {
    return undefined;
  }
  const raw = (input as { not_before: unknown }).not_before;
  if (typeof raw !== "string") return undefined;
  const canonical = normalizeInstant(raw);
  if (canonical === undefined || isUtcMondayMidnight(canonical)) return undefined;
  return nextUtcMondayMidnight(canonical);
}

export function parseAggregatePolicy(input: unknown): AggregateOnlyPolicy {
  const parsed = McpPolicySchema.safeParse(input);
  if (!parsed.success) {
    const hint = notBeforeHint(input);
    throw new Error(
      hint === undefined
        ? "invalid MCP policy"
        : `invalid MCP policy: not_before must be Monday 00:00:00.000 UTC; use ${hint}`,
    );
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
  /** Attribution only, so a denied expired or revoked token is auditable. */
  auditIdOf(raw: string): string;
};

export function createTokenService(db: SealedSqlCipherDb): TokenService {
  const mint = (
    kind: TokenRow["kind"],
    grant: unknown,
    expires_at: string,
  ): MintedToken => {
    const token = `tnc_${randomBytes(32).toString("base64url")}`;
    const token_id = randomUUID();
    db.insertToken({
      token_id,
      token_hash: hashToken(token),
      kind,
      grant_json: JSON.stringify(grant),
      expires_at,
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
      return mint("mcp", policy, policy.expires_at);
    },
    mintIngest(domain, source, expiresAt) {
      if (isReservedAppleHealthSource(source)) {
        throw new Error(`source "${RESERVED_APPLE_HEALTH_SOURCE}" is reserved`);
      }
      const grant = IngestGrantSchema.safeParse({
        domain,
        source,
        allowed_kinds: ["metric"],
        allowed_tags: [],
      });
      const expiry = iso8601ExpiresAt.safeParse(
        expiresAt ?? new Date(Date.now() + INGEST_TTL_MS).toISOString(),
      );
      if (!grant.success || !expiry.success) {
        throw new Error("invalid ingest token parameters");
      }
      return mint("ingest", grant.data, expiry.data);
    },
    revoke(tokenId) {
      if (!db.revokeToken(tokenId)) throw new Error("unknown token id");
    },
    auditIdOf: (raw) => db.findTokenByHash(hashToken(raw))?.token_id ?? "unknown",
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
