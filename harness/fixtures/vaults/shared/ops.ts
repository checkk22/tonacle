import {
  CANARY_SECRET,
  CLOSED_DOMAINS,
  INGEST_CONFLICT_LIMIT,
  INGEST_CONFLICT_WINDOW_MS,
  ingestConflictAuditId,
  ingestConflictRateLimitedAuditId,
  normalizeInstant,
  publishedPointCount,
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
import type {
  IngestTokenRecord,
  McpTokenRecord,
  StoredEvent,
  VaultMutations,
} from "./types.js";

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

const SENSITIVITY_RANK: Record<string, number> = {
  public: 0,
  internal: 1,
  secret: 2,
  top_secret: 3,
};

export function loadVault(
  dataDir: string,
  master: string,
  mutations: VaultMutations = {},
): VaultPaths {
  const vp: VaultPaths = { dataDir, master, mutations };
  ensureLayout(vp);
  return vp;
}

export function mintMcp(vp: VaultPaths, policy: McpTokenPolicy): McpTokenRecord {
  // McpPolicySchema requires at least one domain, metrics, and not_before.
  if (policy.domains.length === 0) throw new Error("invalid policy: empty domains");
  if (policy.allowed_metrics.length === 0) throw new Error("invalid policy: empty allowed_metrics");
  if (!policy.not_before) throw new Error("invalid policy: missing not_before");
  const notBefore = normalizeInstant(policy.not_before);
  if (
    notBefore === undefined ||
    !/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/.test(notBefore) ||
    new Date(notBefore).getUTCDay() !== 1
  ) {
    if (notBefore !== undefined) {
      const d = new Date(notBefore);
      const utcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
      const day = new Date(utcMidnight).getUTCDay();
      const addDays = day === 1 ? 7 : day === 0 ? 1 : 8 - day;
      const hint = new Date(utcMidnight + addDays * 86_400_000).toISOString();
      throw new Error(
        `invalid MCP policy: not_before must be Monday 00:00:00.000 UTC; use ${hint}`,
      );
    }
    throw new Error("invalid MCP policy");
  }
  const { token, token_id } = newToken("mcp");
  const rec: McpTokenRecord = { kind: "mcp", token, token_id, policy, revoked: false };
  const meta = readMeta(vp);
  meta.tokens.push(rec);
  writeMeta(vp, meta);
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
  const { token, token_id } = newToken("ingest");
  const rec: IngestTokenRecord = {
    kind: "ingest",
    token,
    token_id,
    domain: domain as Domain,
    source,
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
): { status: number; body: Record<string, unknown> } {
  const tok = findToken(vp, tokenRaw);
  if (!tok || tok.kind !== "ingest" || tok.revoked) {
    appendAudit(vp, "deny", tok?.token_id ?? "unknown");
    return { status: 403, body: { error: { code: "PERMISSION_DENIED" } } };
  }
  const now = Date.now();
  const boundSource = tok.source;
  const boundDomain = tok.domain;
  const limitKey = fixtureBucketKey(vp, boundDomain, boundSource, tok.token_id);
  if (
    !vp.mutations.skipIngestConflictRateLimit &&
    fixtureConflictRateLimited(limitKey, now)
  ) {
    return { status: 429, body: { error: { code: "TOO_MANY_REQUESTS" } } };
  }
  if (!vp.mutations.skipDomainCheck && event.domain !== tok.domain) {
    appendAudit(vp, "deny", tok.token_id);
    return { status: 403, body: { error: { code: "PERMISSION_DENIED" } } };
  }
  if (event.source !== tok.source) {
    appendAudit(vp, "deny", tok.token_id);
    return { status: 403, body: { error: { code: "PERMISSION_DENIED" } } };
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
      const known = findStoredMetric(store.events, boundSource, metric, occurred_at);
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
              ingestConflictRateLimitedAuditId(boundDomain, boundSource, noted.count),
            );
          }
          if (noted.limited) {
            return { status: 429, body: { error: { code: "TOO_MANY_REQUESTS" } } };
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
        source: boundSource,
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
): { allow: true; payload: Record<string, unknown> | Record<string, number | string>[] } | { allow: false; token_id: string } {
  const tok = findToken(vp, tokenRaw);
  if (!tok || tok.kind !== "mcp" || tok.revoked) {
    appendAudit(vp, "deny", tok?.token_id ?? "unknown");
    return { allow: false, token_id: tok?.token_id ?? "unknown" };
  }
  if (Date.parse(tok.policy.expires_at) < Date.now()) {
    appendAudit(vp, "deny", tok.token_id);
    return { allow: false, token_id: tok.token_id };
  }
  if (!tok.policy.domains.includes("health") || tok.policy.domains.length === 0) {
    appendAudit(vp, "deny", tok.token_id);
    return { allow: false, token_id: tok.token_id };
  }
  if (typeof args["domain"] === "string" && args["domain"] !== "health") {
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

  const store = readDomain(vp, "health");
  let events = store.events;
  const maxSens = tok.policy.max_sensitivity;
  if (maxSens) {
    const maxRank = SENSITIVITY_RANK[maxSens] ?? 0;
    events = events.filter((e) => (SENSITIVITY_RANK[e.sensitivity] ?? 99) <= maxRank);
  }
  const notBefore = normalizeInstant(tok.policy.not_before) ?? tok.policy.not_before;
  events = events.filter((e) => {
    const instant = normalizeInstant(e.occurred_at);
    return instant !== undefined && instant >= notBefore;
  });

  if (tok.policy.granularity === "week") {
    const series = weekSeries(
      events,
      metric,
      tok.policy.min_bucket_size,
      {
        max_sensitivity: tok.policy.max_sensitivity,
        min_bucket_size: tok.policy.min_bucket_size,
        not_before: notBefore,
      },
      // Mutant still persists freezes (admin excluded_frozen) but never reads them.
      vp.mutations.skipWeekFreeze ? [] : store.frozenWeeks,
      (row) => {
        store.frozenWeeks.push(row);
        writeDomain(vp, "health", store);
      },
    );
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
  if (Date.parse(tok.policy.expires_at) < Date.now()) return [];
  if (tok.policy.domains.includes("health")) return ["health_aggregate"];
  return [];
}

export { verifyAuditChain };
