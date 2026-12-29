import { readFileSync } from "node:fs";
import {
  CANARY_SECRET,
  CLOSED_DOMAINS,
  IMPORT_AUDIT_TOKEN_ID,
  isoWeekUtc,
  MAX_WEEK_BUCKETS,
  publishedPointCount,
  type AggregatePayload,
  type Domain,
  type IngestEvent,
  type McpTokenPolicy,
  WITNESS_EXPECTED_AGGREGATE,
} from "../../../lib/contract.js";
import { newToken } from "./crypto.js";
import { appendAudit, verifyAuditChain } from "./audit-log.js";
import {
  CsvImportError,
  parseMetricCsv,
} from "./csv-import.js";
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

const SENSITIVITY_RANK: Record<string, number> = {
  public: 0,
  internal: 1,
  secret: 2,
  top_secret: 3,
};

const METRIC_FLOOR: Record<Domain, string> = {
  health: "secret",
  finance: "top_secret",
  home: "internal",
  docs: "internal",
};

function raiseMetricFloor(domain: Domain, sensitivity: string): string {
  const floor = METRIC_FLOOR[domain];
  const rank = SENSITIVITY_RANK[sensitivity] ?? 0;
  const floorRank = SENSITIVITY_RANK[floor] ?? 0;
  return rank >= floorRank ? sensitivity : floor;
}

function findLiveMetricValue(
  events: StoredEvent[],
  source: string,
  metric: string,
  occurredAt: string,
): number | undefined {
  for (const event of events) {
    if (event.source !== source || event.occurred_at !== occurredAt) continue;
    const value = event.metrics?.[metric];
    if (typeof value === "number") return value;
  }
  return undefined;
}

function weekBuckets(
  events: StoredEvent[],
  metric: string,
  floor: number,
  now: Date,
): AggregatePayload[] | null {
  const current = isoWeekUtc(now);
  const byWeek = new Map<string, number[]>();
  for (const event of events) {
    const value = event.metrics?.[metric];
    if (typeof value !== "number") continue;
    const ms = Date.parse(event.occurred_at);
    if (Number.isNaN(ms)) continue;
    const week = isoWeekUtc(new Date(ms));
    if (!(week < current)) continue;
    const list = byWeek.get(week);
    if (list) list.push(value);
    else byWeek.set(week, [value]);
  }
  const labels = [...byWeek.keys()].sort();
  const published: AggregatePayload[] = [];
  for (const bucket of labels) {
    const values = byWeek.get(bucket)!;
    const n = publishedPointCount(values.length, floor);
    if (!(n > 0)) continue;
    const prefix = values.slice(0, n);
    const avg = prefix.reduce((a, b) => a + b, 0) / prefix.length;
    published.push({ count: prefix.length, avg, bucket });
  }
  if (published.length === 0) return null;
  return published.slice(-MAX_WEEK_BUCKETS);
}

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
  // McpPolicySchema requires at least one domain.
  if (policy.domains.length === 0) throw new Error("invalid policy: empty domains");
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
  if (!vp.mutations.skipDomainCheck && event.domain !== tok.domain) {
    appendAudit(vp, "deny", tok.token_id);
    return { status: 403, body: { error: { code: "PERMISSION_DENIED" } } };
  }
  if (event.source !== tok.source) {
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
    const store = readDomain(vp, event.domain);
    for (const [metric, value] of Object.entries(event.metrics ?? {})) {
      const existing = findLiveMetricValue(
        store.events,
        event.source,
        metric,
        event.occurred_at,
      );
      if (existing !== undefined) {
        if (existing !== value) {
          appendAudit(vp, "deny", tok.token_id);
          return { status: 403, body: { error: { code: "PERMISSION_DENIED" } } };
        }
        continue;
      }
      const stored: StoredEvent = {
        domain: event.domain,
        source: event.source,
        sensitivity: sensitivity as IngestEvent["sensitivity"],
        occurred_at: event.occurred_at,
        metrics: { [metric]: value },
        id: `${Date.now()}-${store.events.length}`,
      };
      if (event.raw_notes !== undefined) stored.raw_notes = event.raw_notes;
      if (event.payload !== undefined) stored.payload = event.payload;
      store.events.push(stored);
    }
    writeDomain(vp, event.domain, store);
  }
  appendAudit(vp, "allow", tok.token_id);
  return { status: 200, body: { ok: true } };
}

export function aggregateHealth(
  vp: VaultPaths,
  tokenRaw: string,
  args: Record<string, unknown>,
):
  | { allow: true; payload: Record<string, unknown> | AggregatePayload[] }
  | { allow: false; token_id: string } {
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
  const extraKeys = Object.keys(args).filter((k) => k !== "metric");
  if (extraKeys.length > 0) {
    appendAudit(vp, "deny", tok.token_id);
    return { allow: false, token_id: tok.token_id };
  }
  const metric = args["metric"];
  if (metric !== "heart_rate") {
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

  if (tok.policy.granularity === "week") {
    const series = weekBuckets(
      events,
      "heart_rate",
      tok.policy.min_bucket_size,
      new Date(),
    );
    if (series === null) {
      appendAudit(vp, "deny", tok.token_id);
      return { allow: false, token_id: tok.token_id };
    }
    if (vp.mutations.leakCanaryInMcp && series[0]) {
      series[0] = { ...series[0], bucket: CANARY_SECRET };
    }
    appendAudit(vp, "allow", tok.token_id);
    return { allow: true, payload: series };
  }

  const values = events
    .map((e) => e.metrics?.["heart_rate"])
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

export function importCsv(
  vp: VaultPaths,
  opts: { domain: string; source: string; sensitivity: string; file: string },
): { imported: number; skipped: number } {
  if (!(CLOSED_DOMAINS as readonly string[]).includes(opts.domain)) {
    throw new CsvImportError("invalid domain");
  }
  const domain = opts.domain as Domain;
  if (!(opts.sensitivity in SENSITIVITY_RANK)) {
    throw new CsvImportError("invalid sensitivity");
  }
  if (opts.source.length === 0) throw new CsvImportError("invalid source");

  let text: string;
  try {
    text = readFileSync(opts.file, "utf8");
  } catch {
    throw new CsvImportError("cannot read file");
  }

  const rows = parseMetricCsv(text);
  const sensitivity = raiseMetricFloor(domain, opts.sensitivity);
  const store = readDomain(vp, domain);
  const pending: StoredEvent[] = [];
  let imported = 0;
  let skipped = 0;

  for (const row of rows) {
    const existing = findLiveMetricValue(
      [...store.events, ...pending],
      opts.source,
      row.metric,
      row.occurred_at,
    );
    if (existing !== undefined) {
      if (existing !== row.value) {
        throw new CsvImportError(`line ${row.line}: conflicting value`);
      }
      skipped += 1;
      continue;
    }
    pending.push({
      domain,
      source: opts.source,
      sensitivity: sensitivity as IngestEvent["sensitivity"],
      occurred_at: row.occurred_at,
      metrics: { [row.metric]: row.value },
      id: `csv-${row.occurred_at}-${row.metric}-${store.events.length + pending.length}`,
    });
    imported += 1;
  }

  if (pending.length > 0) {
    store.events.push(...pending);
    writeDomain(vp, domain, store);
  }
  appendAudit(vp, "allow", IMPORT_AUDIT_TOKEN_ID);
  return { imported, skipped };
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
