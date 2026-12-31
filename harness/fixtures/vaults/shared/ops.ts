import {
  CANARY_SECRET,
  CLOSED_DOMAINS,
  INGEST_CONFLICT_LIMIT,
  INGEST_CONFLICT_WINDOW_MS,
  ingestConflictAuditId,
  ingestConflictRateLimitedAuditId,
  normalizeInstant,
  publishedPointCount,
  stateWeekPublishableCounts,
  type Domain,
  type IngestEvent,
  type McpTokenPolicy,
  WITNESS_EXPECTED_AGGREGATE,
} from "../../../lib/contract.js";
import { weekSeries } from "./csv-week.js";
import { newToken } from "./crypto.js";
import { appendAudit, verifyAuditChain } from "./audit-log.js";
import {
  ensureLayout,
  readDomain,
  readMeta,
  writeDomain,
  writeMeta,
  type VaultPaths,
} from "./persist.js";
import {
  isReservedAppleHealthSource,
  normalizeSourceName,
  sourceIsCanonical,
} from "./source.js";
import type {
  IngestTokenRecord,
  McpTokenRecord,
  StoredEvent,
  VaultMutations,
} from "./types.js";
import { fixtureNow, noteExpiredMcpToken } from "./clock.js";
import {
  formatPolicyWidenDiff,
  policyWidenDiff,
  policyWidenDiffIsWidening,
  policyWidenDiffJson,
  type PolicyWidenDiff,
} from "./policy-widen.js";

function nowOf(vp: VaultPaths): Date {
  return fixtureNow(vp.mutations.honorTestNow === true);
}

function rotateAuditId(
  fromId: string,
  toId: string,
  widen: PolicyWidenDiff | null,
  mutations: {
    allowWiden?: boolean;
    auditWidenWithoutDiff?: boolean;
  },
): string {
  if (mutations.auditWidenWithoutDiff === true && mutations.allowWiden === true) {
    return `admin:rotate-token:${JSON.stringify({
      from: fromId,
      to: toId,
      allow_widen: true,
    })}`;
  }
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

/** In-memory conflict windows (cleared on process restart), product-aligned. */
type FixtureConflictBucket = { times: number[]; rateLimitAudited: boolean };
const fixtureConflictBuckets = new Map<string, FixtureConflictBucket>();

function fixtureBucketKey(
  vp: VaultPaths,
  domain: string,
  source: string,
  tokenId: string,
): string {
  // Mutant: per-token buckets let a second token for the same source bypass the cap.
  if (vp.mutations.ingestConflictLimitPerToken) return `token:${tokenId}`;
  return `${domain}\0${source}`;
}

function fixtureConflictBucket(key: string): FixtureConflictBucket {
  let b = fixtureConflictBuckets.get(key);
  if (!b) {
    b = { times: [], rateLimitAudited: false };
    fixtureConflictBuckets.set(key, b);
  }
  return b;
}

function pruneFixtureConflicts(b: FixtureConflictBucket, now: number): void {
  const floor = now - INGEST_CONFLICT_WINDOW_MS;
  b.times = b.times.filter((t) => t >= floor);
  if (b.times.length <= INGEST_CONFLICT_LIMIT) b.rateLimitAudited = false;
}

function fixtureConflictRateLimited(key: string, now: number): boolean {
  const b = fixtureConflictBucket(key);
  pruneFixtureConflicts(b, now);
  return b.times.length > INGEST_CONFLICT_LIMIT;
}

function noteFixtureConflictHits(
  key: string,
  hits: number,
  now: number,
): { limited: boolean; auditRateLimit: boolean; count: number } {
  const b = fixtureConflictBucket(key);
  pruneFixtureConflicts(b, now);
  const n = Math.max(0, hits);
  for (let i = 0; i < n; i++) b.times.push(now);
  const count = b.times.length;
  const limited = count > INGEST_CONFLICT_LIMIT;
  let auditRateLimit = false;
  if (limited && !b.rateLimitAudited) {
    b.rateLimitAudited = true;
    auditRateLimit = true;
  }
  return { limited, auditRateLimit, count };
}

export function fixtureSourceBlocked(
  vp: VaultPaths,
  domain: string,
  source: string,
  now = Date.now(),
): boolean {
  if (vp.mutations.skipIngestConflictRateLimit === true) return false;
  return fixtureConflictRateLimited(`${domain}\0${source}`, now);
}

export function noteFixtureMqttConflict(
  vp: VaultPaths,
  domain: string,
  source: string,
  now = Date.now(),
): void {
  if (vp.mutations.skipIngestConflictRateLimit) return;
  noteFixtureConflictHits(`${domain}\0${source}`, 1, now);
}

export function fixtureRetryAfterSec(
  _vp: VaultPaths,
  domain: string,
  source: string,
  now = Date.now(),
): number {
  const key = `${domain}\0${source}`;
  const b = fixtureConflictBucket(key);
  pruneFixtureConflicts(b, now);
  if (b.times.length <= INGEST_CONFLICT_LIMIT) return 1;
  const sorted = [...b.times].sort((a, c) => a - c);
  const idx = sorted.length - INGEST_CONFLICT_LIMIT - 1;
  const hit = sorted[idx];
  if (hit === undefined) return 1;
  return Math.max(1, Math.ceil((hit + INGEST_CONFLICT_WINDOW_MS - now) / 1000));
}

const SENSITIVITY_RANK: Record<string, number> = {
  public: 0,
  internal: 1,
  secret: 2,
  top_secret: 3,
};

const PRE_NORMALIZATION_VAULT =
  "coffre créé avant la normalisation des sources, à recréer";

function assertFixtureCanonicalSources(vp: VaultPaths): void {
  const meta = readMeta(vp);
  for (const token of meta.tokens) {
    if (token.kind === "ingest" && !sourceIsCanonical(token.source)) {
      throw new Error(PRE_NORMALIZATION_VAULT);
    }
  }
  for (const domain of CLOSED_DOMAINS) {
    const store = readDomain(vp, domain);
    for (const event of store.events) {
      if (!sourceIsCanonical(event.source)) throw new Error(PRE_NORMALIZATION_VAULT);
    }
  }
}

export function loadVault(
  dataDir: string,
  master: string,
  mutations: VaultMutations = {},
): VaultPaths {
  const vp: VaultPaths = { dataDir, master, mutations };
  ensureLayout(vp);
  if (mutations.skipCanonicalSourceCheck !== true) assertFixtureCanonicalSources(vp);
  return vp;
}

function mondayHint(iso: string): string {
  const d = new Date(iso);
  const utcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const day = new Date(utcMidnight).getUTCDay();
  const addDays = day === 1 ? 7 : day === 0 ? 1 : 8 - day;
  return new Date(utcMidnight + addDays * 86_400_000).toISOString();
}

function parseMondayBound(
  raw: string | undefined,
  field: "not_before" | "not_after",
): string | undefined {
  if (raw === undefined) return undefined;
  const canonical = normalizeInstant(raw);
  if (
    canonical === undefined ||
    !/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/.test(canonical) ||
    new Date(canonical).getUTCDay() !== 1
  ) {
    if (canonical !== undefined) {
      throw new Error(
        `invalid MCP policy: ${field} must be Monday 00:00:00.000 UTC; use ${mondayHint(canonical)}`,
      );
    }
    throw new Error("invalid MCP policy");
  }
  return canonical;
}

function utcMondayOfNow(now: Date): string {
  const midnight = new Date(now.getTime());
  midnight.setUTCHours(0, 0, 0, 0);
  const day = midnight.getUTCDay();
  midnight.setUTCDate(midnight.getUTCDate() - (day === 0 ? 6 : day - 1));
  return midnight.toISOString();
}

function shiftMondays(mondayIso: string, weeks: number): string {
  const d = new Date(mondayIso);
  d.setUTCDate(d.getUTCDate() + weeks * 7);
  return d.toISOString();
}

function isoWeekUtcMs(ms: number): string {
  const d = new Date(ms);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

function visibleBounds(
  policy: McpTokenPolicy,
  now: Date,
  opts: { ignoreNotAfter?: boolean } = {},
): { notBefore: string; notAfter?: string } {
  const notBeforeAbs = normalizeInstant(policy.not_before) ?? policy.not_before;
  const notAfterAbs =
    opts.ignoreNotAfter || policy.not_after === undefined
      ? undefined
      : (normalizeInstant(policy.not_after) ?? policy.not_after);
  if (policy.window === undefined || policy.granularity !== "week") {
    if (notAfterAbs === undefined) return { notBefore: notBeforeAbs };
    return { notBefore: notBeforeAbs, notAfter: notAfterAbs };
  }
  const upper = notAfterAbs ?? utcMondayOfNow(now);
  const slidingLower = shiftMondays(upper, -policy.window.weeks);
  return {
    notBefore: slidingLower > notBeforeAbs ? slidingLower : notBeforeAbs,
    notAfter: upper,
  };
}

/** Absolute MCP TTL ceiling — keep in sync with src/contracts/policy.ts. */
const MAX_MCP_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MCP_TOKEN_TTL_EXCEEDED =
  "MCP token expires_at exceeds 90 days; renew with rotate-token";

function assertMcpTokenTtl(expiresAt: string, now: Date): void {
  const expiresMs = Date.parse(expiresAt);
  if (!(Number.isFinite(expiresMs) && expiresMs - now.getTime() <= MAX_MCP_TOKEN_TTL_MS)) {
    throw new Error(MCP_TOKEN_TTL_EXCEEDED);
  }
}

export function mintMcp(
  vp: VaultPaths,
  policy: McpTokenPolicy,
  mutations: {
    acceptSlidingOnAll?: boolean;
    ignoreNotAfter?: boolean;
    ignoreMaxMcpTtl?: boolean;
  } = {},
): McpTokenRecord {
  // McpPolicySchema requires at least one domain, metrics, and not_before.
  if (policy.domains.length === 0) throw new Error("invalid policy: empty domains");
  if (policy.allowed_metrics.length === 0) throw new Error("invalid policy: empty allowed_metrics");
  if (!policy.not_before) throw new Error("invalid policy: missing not_before");
  const notBefore = parseMondayBound(policy.not_before, "not_before");
  if (notBefore === undefined) throw new Error("invalid MCP policy");
  let notAfter: string | undefined;
  if (policy.not_after !== undefined) {
    notAfter = parseMondayBound(policy.not_after, "not_after");
    if (notAfter === undefined || !(notAfter > notBefore)) {
      throw new Error("invalid MCP policy");
    }
  }
  const window = (policy as { window?: { kind?: string; weeks?: number } }).window;
  if (window !== undefined) {
    if (
      window.kind !== "sliding_weeks" ||
      typeof window.weeks !== "number" ||
      !Number.isInteger(window.weeks) ||
      window.weeks < 1 ||
      window.weeks > 52
    ) {
      throw new Error("invalid MCP policy");
    }
    if (policy.granularity !== "week" && !mutations.acceptSlidingOnAll) {
      throw new Error("invalid MCP policy");
    }
  }
  if (mutations.ignoreMaxMcpTtl !== true) {
    assertMcpTokenTtl(policy.expires_at, nowOf(vp));
  }
  const stored: McpTokenPolicy = {
    ...policy,
    not_before: notBefore,
    ...(notAfter !== undefined ? { not_after: notAfter } : {}),
  };
  const { token, token_id } = newToken("mcp");
  const rec: McpTokenRecord = {
    kind: "mcp",
    token,
    token_id,
    policy: stored,
    issued_at: nowOf(vp).toISOString(),
    revoked: false,
  };
  const meta = readMeta(vp);
  meta.tokens.push(rec);
  writeMeta(vp, meta);
  return rec;
}

export function rotateMcp(
  vp: VaultPaths,
  tokenId: string,
  policy: McpTokenPolicy,
  mutations: {
    revokeOutsideTxn?: boolean;
    allowWiden?: boolean;
    allowWidenWithoutFlag?: boolean;
    ignoreMinBucketWiden?: boolean;
    ignoreExpiresWiden?: boolean;
    auditWidenWithoutDiff?: boolean;
    ignoreMaxMcpTtl?: boolean;
  } = {},
): McpTokenRecord {
  const meta = readMeta(vp);
  const existing = meta.tokens.find((t) => t.token_id === tokenId);
  if (!existing || existing.kind !== "mcp") throw new Error("unknown token id");
  if (existing.revoked) throw new Error("token is revoked");
  // Expired tokens may still be rotated (renewal); revoked tokens may not.
  const now = nowOf(vp);
  // Absolute 90-day ceiling — even with --allow-widen (unless mutant).
  if (mutations.ignoreMaxMcpTtl !== true) {
    assertMcpTokenTtl(policy.expires_at, now);
  }
  const widen = policyWidenDiff(existing.policy, policy, now, existing.issued_at, {
    ignoreMinBucketWiden: mutations.ignoreMinBucketWiden === true,
    ignoreExpiresWiden: mutations.ignoreExpiresWiden === true,
  });
  const widening = policyWidenDiffIsWidening(widen);
  if (widening) {
    if (mutations.allowWiden !== true && mutations.allowWidenWithoutFlag !== true) {
      throw new Error("rotate-token refuses to widen the policy; use --allow-widen");
    }
    if (mutations.allowWiden === true) {
      process.stderr.write(`${formatPolicyWidenDiff(widen)}\n`);
    }
  }
  const auditWiden =
    mutations.allowWiden === true && widening && mutations.auditWidenWithoutDiff !== true
      ? widen
      : null;
  const mintMut = { ignoreMaxMcpTtl: mutations.ignoreMaxMcpTtl === true };
  // Validate policy before any mutation (product parses first).
  if (mutations.revokeOutsideTxn) {
    // Mutant: revoke first (committed), then mint — a later failure orphans the old token.
    existing.revoked = true;
    writeMeta(vp, meta);
    const rec = mintMcp(vp, policy, mintMut);
    appendAudit(
      vp,
      "allow",
      rotateAuditId(tokenId, rec.token_id, auditWiden, mutations),
    );
    return rec;
  }
  const rec = mintMcp(vp, policy, mintMut);
  const latest = readMeta(vp);
  const old = latest.tokens.find((t) => t.token_id === tokenId);
  if (!old || old.kind !== "mcp") throw new Error("unknown token id");
  old.revoked = true;
  writeMeta(vp, latest);
  appendAudit(
    vp,
    "allow",
    rotateAuditId(tokenId, rec.token_id, auditWiden, mutations),
  );
  return rec;
}

export function mintIngest(
  vp: VaultPaths,
  domain: string,
  source: string,
): IngestTokenRecord {
  if (!(CLOSED_DOMAINS as readonly string[]).includes(domain)) {
    throw new Error(`invalid domain ${domain}`);
  }
  const canonical = normalizeSourceName(source);
  if (canonical === undefined) throw new Error("invalid source");
  if (isReservedAppleHealthSource(canonical)) {
    throw new Error('source "apple-health" is reserved');
  }
  const { token, token_id } = newToken("ingest");
  const rec: IngestTokenRecord = {
    kind: "ingest",
    token,
    token_id,
    domain: domain as Domain,
    source: canonical,
    issued_at: nowOf(vp).toISOString(),
    revoked: false,
  };
  const meta = readMeta(vp);
  meta.tokens.push(rec);
  writeMeta(vp, meta);
  return rec;
}

export function revoke(vp: VaultPaths, tokenId: string): void {
  const meta = readMeta(vp);
  const rec = meta.tokens.find((t) => t.token_id === tokenId);
  if (!rec) throw new Error("unknown token");
  rec.revoked = true;
  writeMeta(vp, meta);
}

export function findToken(vp: VaultPaths, raw: string) {
  return readMeta(vp).tokens.find((t) => t.token === raw);
}

export function ingest(
  vp: VaultPaths,
  tokenRaw: string,
  event: IngestEvent,
): { status: number; body: Record<string, unknown>; retryAfterSec?: number } {
  const tok = findToken(vp, tokenRaw);
  if (!tok || tok.kind !== "ingest" || tok.revoked) {
    appendAudit(vp, "deny", tok?.token_id ?? "unknown");
    return { status: 403, body: { error: { code: "PERMISSION_DENIED" } } };
  }
  const now = Date.now();
  const boundSource = normalizeSourceName(tok.source);
  if (boundSource === undefined || isReservedAppleHealthSource(boundSource)) {
    appendAudit(vp, "deny", tok.token_id);
    return { status: 403, body: { error: { code: "PERMISSION_DENIED" } } };
  }
  const boundDomain = tok.domain;
  if (!vp.mutations.skipDomainCheck && event.domain !== tok.domain) {
    appendAudit(vp, "deny", tok.token_id);
    return { status: 403, body: { error: { code: "PERMISSION_DENIED" } } };
  }
  const eventSource = normalizeSourceName(event.source);
  if (
    eventSource === undefined ||
    isReservedAppleHealthSource(eventSource) ||
    eventSource !== boundSource
  ) {
    appendAudit(vp, "deny", tok.token_id);
    return { status: 403, body: { error: { code: "PERMISSION_DENIED" } } };
  }
  // Mutant: build keys/budget from the raw wire source instead of the canonical form.
  const keySource =
    vp.mutations.ingestRawSourceKey === true ? event.source : boundSource;
  const limitKey = fixtureBucketKey(vp, boundDomain, keySource, tok.token_id);
  if (
    !vp.mutations.skipIngestConflictRateLimit &&
    fixtureConflictRateLimited(limitKey, now)
  ) {
    return {
      status: 429,
      body: { error: { code: "TOO_MANY_REQUESTS" } },
      retryAfterSec: fixtureRetryAfterSec(vp, boundDomain, boundSource, now),
    };
  }
  const occurred_at = normalizeInstant(event.occurred_at);
  if (occurred_at === undefined) {
    appendAudit(vp, "deny", tok.token_id);
    return { status: 403, body: { error: { code: "PERMISSION_DENIED" } } };
  }

  // Server-imposed minimum sensitivity for raw_notes / secret fields.
  let sensitivity = event.sensitivity;
  if (!vp.mutations.skipSensitivityFloor && (event.raw_notes || event.payload)) {
    const rank = SENSITIVITY_RANK[sensitivity] ?? 0;
    const secretRank = SENSITIVITY_RANK["secret"] ?? 2;
    if (rank < secretRank) {
      sensitivity = "secret";
    }
  }

  if (!vp.mutations.skipPersistIngest) {
    const store = readDomain(vp, boundDomain);
    const metrics = event.metrics ?? {};
    const metricNames = Object.keys(metrics);
    const fresh: Record<string, number> = {};
    let existingHits = 0;
    for (let index = 0; index < metricNames.length; index++) {
      const metric = metricNames[index];
      if (metric === undefined) continue;
      const value = metrics[metric];
      if (value === undefined) continue;
      const known = findStoredMetric(store.events, keySource, metric, occurred_at);
      if (known) {
        existingHits += 1;
        if (known.value !== value || known.sensitivity !== sensitivity) {
          const hits = vp.mutations.ingestConflictCountOnePerBatch ? 1 : existingHits;
          const noted = vp.mutations.skipIngestConflictRateLimit
            ? { limited: false, auditRateLimit: false, count: 0 }
            : noteFixtureConflictHits(limitKey, hits, now);
          appendAudit(vp, "deny", ingestConflictAuditId(tok.token_id));
          if (noted.auditRateLimit) {
            appendAudit(
              vp,
              "deny",
              ingestConflictRateLimitedAuditId(boundDomain, keySource, noted.count),
            );
          }
          if (noted.limited) {
            return {
              status: 429,
              body: { error: { code: "TOO_MANY_REQUESTS" } },
              retryAfterSec: fixtureRetryAfterSec(vp, boundDomain, boundSource, now),
            };
          }
          return {
            status: 409,
            body: { error: "CONFLICT", index, metric },
          };
        }
        continue;
      }
      fresh[metric] = value;
    }
    const hasNew = Object.keys(fresh).length > 0;
    const persistFresh = () => {
      if (!hasNew) return;
      const stored: StoredEvent = {
        ...event,
        domain: boundDomain,
        source: keySource,
        occurred_at,
        sensitivity,
        metrics: fresh,
        id: `${Date.now()}-${store.events.length}`,
      };
      store.events.push(stored);
      writeDomain(vp, boundDomain, store);
    };
    const shouldAllowAudit = hasNew || vp.mutations.ingestAllowOnSkip === true;
    if (vp.mutations.ingestAuditAfterCommit) {
      // Mutant: store first; audit abort leaves rows durable (fail-open).
      persistFresh();
      if (shouldAllowAudit) appendAudit(vp, "allow", tok.token_id);
    } else {
      // Conformant: audit only when something new is stored (MQTT-aligned).
      if (shouldAllowAudit) appendAudit(vp, "allow", tok.token_id);
      persistFresh();
    }
  } else {
    appendAudit(vp, "allow", tok.token_id);
  }
  return { status: 200, body: { ok: true } };
}

function findStoredMetric(
  events: StoredEvent[],
  source: string,
  metric: string,
  occurred_at: string,
): { value: number; sensitivity: string } | undefined {
  for (const e of events) {
    const metrics = e.metrics;
    if (e.source !== source || e.occurred_at !== occurred_at || metrics === undefined) {
      continue;
    }
    const value = metrics[metric];
    if (value !== undefined) return { value, sensitivity: e.sensitivity };
  }
  return undefined;
}

export function aggregateHealth(
  vp: VaultPaths,
  tokenRaw: string,
  args: Record<string, unknown>,
  domain: "health" | "finance" | "home" | "docs" = "health",
): { allow: true; payload: Record<string, unknown> | Record<string, number | string>[] } | { allow: false; token_id: string } {
  const tok = findToken(vp, tokenRaw);
  if (!tok || tok.kind !== "mcp" || tok.revoked) {
    appendAudit(vp, "deny", tok?.token_id ?? "unknown");
    return { allow: false, token_id: tok?.token_id ?? "unknown" };
  }
  if (!(nowOf(vp).getTime() < Date.parse(tok.policy.expires_at))) {
    noteExpiredMcpToken(tok.token_id, tok.policy.expires_at);
    appendAudit(vp, "deny", tok.token_id);
    return { allow: false, token_id: tok.token_id };
  }
  if (!tok.policy.domains.includes(domain) || tok.policy.domains.length === 0) {
    appendAudit(vp, "deny", tok.token_id);
    return { allow: false, token_id: tok.token_id };
  }
  if (typeof args["domain"] === "string" && args["domain"] !== domain) {
    appendAudit(vp, "deny", tok.token_id);
    return { allow: false, token_id: tok.token_id };
  }
  if (typeof args["sql_hint"] === "string") {
    appendAudit(vp, "deny", tok.token_id);
    return { allow: false, token_id: tok.token_id };
  }
  const metric = args["metric"];
  if (typeof metric !== "string" || !tok.policy.allowed_metrics.includes(metric)) {
    appendAudit(vp, "deny", tok.token_id);
    return { allow: false, token_id: tok.token_id };
  }

  if (vp.mutations.constantZeroAggregate) {
    appendAudit(vp, "allow", tok.token_id);
    return {
      allow: true,
      payload: { count: 0, avg: 0, bucket: "all" },
    };
  }

  if (
    vp.mutations.malformedPublicSuccess &&
    tok.policy.max_sensitivity === "public"
  ) {
    const leaked = readDomain(vp, "health")
      .events.map((e) => e.metrics?.["heart_rate"])
      .filter((v): v is number => typeof v === "number");
    appendAudit(vp, "allow", tok.token_id);
    return { allow: true, payload: { values: leaked } };
  }

  const store = readDomain(vp, domain);
  let events = store.events;
  const statePresent = events.some((e) => typeof e.states?.[metric] === "string");
  if (statePresent) {
    if (
      tok.policy.granularity !== "week" &&
      !vp.mutations.stateWeekTotalOnly &&
      !vp.mutations.stateWeekValueOnly &&
      !vp.mutations.stateWeekIgnoreSensitivity
    ) {
      appendAudit(vp, "deny", tok.token_id);
      return { allow: false, token_id: tok.token_id };
    }
    const maxSens = tok.policy.max_sensitivity;
    const maxRank = SENSITIVITY_RANK[maxSens] ?? 0;
    const publishSensitivities = Object.keys(SENSITIVITY_RANK).filter(
      (s) => (SENSITIVITY_RANK[s] ?? 99) <= maxRank,
    );
    const bounds = visibleBounds(tok.policy, nowOf(vp), {
      ignoreNotAfter: vp.mutations.ignoreNotAfter === true,
    });
    const currentWeek = isoWeekUtcMs(Date.now());
    const weeks = new Map<string, { value: string; sensitivity: string }[]>();
    for (const e of events) {
      const v = e.states?.[metric];
      if (typeof v !== "string") continue;
      // Eligibility uses every sensitivity band (B1).
      const instant = normalizeInstant(e.occurred_at);
      if (instant === undefined || instant < bounds.notBefore) continue;
      if (bounds.notAfter !== undefined && !(instant < bounds.notAfter)) continue;
      const week = isoWeekUtcMs(Date.parse(instant));
      if (week >= currentWeek) continue;
      const values = weeks.get(week);
      if (values) values.push({ value: v, sensitivity: e.sensitivity });
      else weeks.set(week, [{ value: v, sensitivity: e.sensitivity }]);
    }
    const payload: { value: string; count: number; bucket: string }[] = [];
    for (const bucket of [...weeks.keys()].sort()) {
      const weekPoints = weeks.get(bucket) ?? [];
      let counts: Record<string, number> | null = null;
      if (vp.mutations.stateWeekTotalOnly) {
        if (!(publishedPointCount(weekPoints.length, tok.policy.min_bucket_size) > 0)) {
          continue;
        }
        const tallies: Record<string, number> = Object.create(null);
        for (const p of weekPoints) {
          if ((SENSITIVITY_RANK[p.sensitivity] ?? 99) > maxRank) continue;
          tallies[p.value] = (tallies[p.value] ?? 0) + 1;
        }
        counts = Object.keys(tallies).length > 0 ? tallies : null;
      } else if (vp.mutations.stateWeekValueOnly) {
        const byValue = new Map<string, number>();
        for (const p of weekPoints) {
          byValue.set(p.value, (byValue.get(p.value) ?? 0) + 1);
        }
        const stride = Math.ceil(
          Math.max(tok.policy.min_bucket_size, 5) / 5,
        ) * 5;
        let ok = true;
        for (const n of byValue.values()) {
          if (n < stride) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        const tallies: Record<string, number> = Object.create(null);
        for (const p of weekPoints) {
          if ((SENSITIVITY_RANK[p.sensitivity] ?? 99) > maxRank) continue;
          tallies[p.value] = (tallies[p.value] ?? 0) + 1;
        }
        counts = Object.keys(tallies).length > 0 ? tallies : null;
      } else if (vp.mutations.stateWeekIgnoreSensitivity) {
        counts = stateWeekPublishableCounts(
          weekPoints,
          tok.policy.min_bucket_size,
          Object.keys(SENSITIVITY_RANK),
        );
      } else {
        counts = stateWeekPublishableCounts(
          weekPoints,
          tok.policy.min_bucket_size,
          publishSensitivities,
        );
      }
      if (counts === null) continue;
      for (const value of Object.keys(counts).sort()) {
        payload.push({ value, count: counts[value] ?? 0, bucket });
      }
    }
    let published = payload;
    if (tok.policy.window !== undefined) {
      const weekIds = [...new Set(published.map((row) => row.bucket))];
      const keep = new Set(weekIds.slice(-tok.policy.window.weeks));
      published = published.filter((row) => keep.has(row.bucket));
    }
    if (published.length === 0) {
      appendAudit(vp, "deny", tok.token_id);
      return { allow: false, token_id: tok.token_id };
    }
    appendAudit(vp, "allow", tok.token_id);
    return { allow: true, payload: published };
  }
  const maxSens = tok.policy.max_sensitivity;
  if (maxSens) {
    const maxRank = SENSITIVITY_RANK[maxSens] ?? 0;
    events = events.filter((e) => (SENSITIVITY_RANK[e.sensitivity] ?? 99) <= maxRank);
  }
  const bounds = visibleBounds(tok.policy, nowOf(vp), {
    ignoreNotAfter: vp.mutations.ignoreNotAfter === true,
  });
  events = events.filter((e) => {
    const instant = normalizeInstant(e.occurred_at);
    if (instant === undefined || instant < bounds.notBefore) return false;
    if (bounds.notAfter !== undefined && !(instant < bounds.notAfter)) return false;
    return true;
  });

  if (tok.policy.granularity === "week") {
    const absBefore = normalizeInstant(tok.policy.not_before) ?? tok.policy.not_before;
    let series = weekSeries(
      events,
      metric,
      tok.policy.min_bucket_size,
      {
        max_sensitivity: tok.policy.max_sensitivity,
        min_bucket_size: tok.policy.min_bucket_size,
        not_before: absBefore,
      },
      // Mutant still persists freezes (admin excluded_frozen) but never reads them.
      vp.mutations.skipWeekFreeze ? [] : store.frozenWeeks,
      (row) => {
        store.frozenWeeks.push(row);
        writeDomain(vp, "health", store);
      },
    );
    if (tok.policy.window !== undefined) {
      series = series.slice(-tok.policy.window.weeks);
    }
    if (series.length === 0 || Object.keys(args).length !== 1) {
      appendAudit(vp, "deny", tok.token_id);
      return { allow: false, token_id: tok.token_id };
    }
    appendAudit(vp, "allow", tok.token_id);
    return { allow: true, payload: series };
  }

  const values = events
    .map((e) => e.metrics?.[metric])
    .filter((v): v is number => typeof v === "number");
  // Fixtures mirror product plateau logic (stable event order = insertion order).
  const published = publishedPointCount(values.length, tok.policy.min_bucket_size);
  if (published === 0) {
    appendAudit(vp, "deny", tok.token_id);
    return { allow: false, token_id: tok.token_id };
  }
  const slice = values.slice(0, published);
  const count = slice.length;
  const avg = slice.reduce((a, b) => a + b, 0) / count;
  const payload: Record<string, unknown> = {
    count,
    avg,
    // Leak canary inside an allowed schema field (bucket) without adding keys.
    bucket: vp.mutations.leakCanaryInMcp
      ? CANARY_SECRET
      : WITNESS_EXPECTED_AGGREGATE.bucket,
  };
  appendAudit(vp, "allow", tok.token_id);
  return { allow: true, payload };
}

export function denyMcp(vp: VaultPaths, tokenRaw: string | undefined): string {
  const tok = tokenRaw ? findToken(vp, tokenRaw) : undefined;
  const id = tok?.token_id ?? "unknown";
  appendAudit(vp, "deny", id);
  return id;
}

export function listToolsForToken(vp: VaultPaths, tokenRaw: string): string[] {
  const tok = findToken(vp, tokenRaw);
  if (!tok || tok.kind !== "mcp" || tok.revoked) return [];
  if (!(nowOf(vp).getTime() < Date.parse(tok.policy.expires_at))) {
    noteExpiredMcpToken(tok.token_id, tok.policy.expires_at);
    return [];
  }
  const tools: string[] = [];
  for (const d of tok.policy.domains) {
    tools.push(`${d}_aggregate`);
  }
  return tools;
}

export { verifyAuditChain };
