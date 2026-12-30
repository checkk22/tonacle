# Architecture (Tranche 1 + MQTT bridge)

Tonacle is a sovereign personal-data vault with an MCP gateway. Tranche 1 ships the real `tonacle` binary: HTTP ingest, CSV admin import, MCP aggregate_only reads (`all` | `week`), hashed tokens in `control.db`, HMAC audit chain, revocation. Tranche 2 adds an optional MQTT client ingest bridge (`--mqtt-config`).

## Module map

```mermaid
flowchart TB
  subgraph cli["src/cli — serve / admin"]
    Serve
    Admin
  end

  subgraph server["src/vault — loopback HTTP + MCP + MQTT client"]
    IngestHTTP["POST /ingest"]
    MqttBridge["MQTT bridge"]
    McpHTTP["Streamable HTTP /mcp"]
  end

  subgraph ports["ports — contracts implemented"]
    Tokens
    Policy
    Audit
    Ingest
    Aggregate
  end

  subgraph storage["src/storage — sole SQLite access"]
    DomainDbs["health/finance/home/docs.db"]
    AuditDb["audit.db"]
    ControlDb["control.db"]
  end

  subgraph harness["harness — black box"]
    Scenarios
  end

  Serve --> server
  Admin --> Tokens
  Admin --> Audit
  Admin --> DomainDbs
  IngestHTTP --> Ingest
  MqttBridge --> DomainDbs
  MqttBridge --> Audit
  McpHTTP --> Aggregate
  McpHTTP --> Tokens
  Ingest --> DomainDbs
  Aggregate --> DomainDbs
  Tokens --> ControlDb
  Audit --> AuditDb
  Scenarios -->|TONACLE_BIN| Serve
```

## Boundaries

| From | May import | Must not |
| --- | --- | --- |
| `src/domains/<d>` | `src/contracts`, same domain | other domains, SQLite driver |
| `src/storage` | `src/contracts`, `better-sqlite3-multiple-ciphers` | domains, harness |
| `src/contracts` | zod, other contracts | harness, SQLite |
| `src/vault`, `src/cli.ts` | contracts, storage, SDK | harness |
| `harness/**` | harness only | `src/**` |

## On-disk layout

- `health.db` / `finance.db` / `home.db` / `docs.db` — SQLCipher, HKDF per domain, `records` + `metric_points` + `tombstones` + `frozen_weeks` + `sensitivity_floor`; `import_keys` enforces `UNIQUE (source, metric, occurred_at)` for imported points
- `audit.db` — append-only HMAC-SHA256 chain (key info `tonacle-audit-chain-hmac`)
- `control.db` — hashed capability tokens only (HKDF info `tonacle-control`)
- Storage returns only `SealedSqlCipherDb` (raw better-sqlite3 handle never escapes `src/storage`)

## Request flow

- `POST /ingest`: the bearer token is verified, then each entry of `metrics` becomes one `metric` record via `import_keys` built from `(token.domain, token.source, metric, occurred_at)`. Data conflicts → 409 CONFLICT (whole batch refused); rights denials → opaque 403; rejected-batch existing-key touches feed an in-memory `(domain, source)` budget (shared across tokens); >10 hits/hour → 429 for every write of that source until the window ages out (restart clears). The optional `payload` is stored with `raw_notes`, which is never exposed. Metric names use `METRIC_NAME_RE`.
- MQTT (`--mqtt-config`): client to an external broker; exact-topic map; payload `{occurred_at,value}`; same `import_keys` path and sensitivity floor as `/ingest`. Allow-audit only when a point is actually stored. Rejects audited as `mqtt:reject:<reason>:sub:<id>` (never the raw topic).
- `tonacle admin import-csv`: local CSV (`occurred_at,metric,value`); domain/source/sensitivity come from flags. Works while `serve` holds the DBs open. All-or-nothing; audited as `admin:import-csv` before commit. Prints `{imported,skipped,excluded_frozen}` (`excluded_frozen` = newly stored points whose week is already frozen for that metric).
- `tonacle admin import-apple-health`: streaming Apple Health `export.xml` / zip; no `--source` (always `apple-health`); closed HealthKit map; cumulative metrics rolled up per closed local day; source dedupe Apple Watch → other wearable → iPhone (`watch` | `other_wearable` | `phone`) with groups `(metric, day, source)` only; two streaming passes in one prepared-statement transaction; derived daily rows are origin-tagged (`derived_daily_points` + `export_at`); a newer ExportDate advances `export_at` even when the value is unchanged; only origin-tagged rows may be replaced (`stale_export_skipped` otherwise, unless `--allow-older-export`); raw points stay (`manual_point_kept`); ExportDate required, unique, offset ±14:00, not after now+5 min; closed days use min(ExportDate, today UTC) with TZ-aware last-day close; source names NFKC-normalized to `[a-z0-9._-]`; `apple-health` reserved outside AH import; report includes `excluded_days`; audited as `admin:import-apple-health` in `beforeCommit`, plus `replaced=N` and `allow-older-export:forced=N`.
- `POST /mcp`: stateless. Each request gets its own SDK server and a fresh token verification. `<domain>_aggregate` accepts only `{ "metric": string }`. Granularity (`all` | `week`), metric allowlist, and absolute `not_before` (Monday 00:00:00.000 UTC) are fixed on the MCP policy at mint. `week` returns a list of closed ISO UTC weeks in `content` (wrapped as `{ buckets }` in `structuredContent`), each frozen after first publish under that policy key (`frozen_weeks` `WITHOUT ROWID`, append-only, freeze in `BEGIN IMMEDIATE`). The `allow` audit row is written before the result is returned; any failure becomes the opaque denial.
- Ingest tokens expire after 30 days unless `--expires-at` is given. A key file must have mode `0600`.

## Scope (T1 + T2 MQTT)

- Kind `metric`, mode `aggregate_only` only; policy requires `max_sensitivity`, `granularity`, `allowed_metrics`, and absolute Monday-UTC `not_before`
- Week aggregates: threshold then full-week publish + durable freeze keyed by policy visibility; late points on a frozen week are stored but never published
- MQTT: health domain only; no embedded broker; no late-point counter in this slice; metric names use `METRIC_NAME_RE`
- Out of scope: documents, blobs, FTS, OS keyring, Argon2id, kill switch, `filtered` policies, brand-specific CSV mappings, sliding time windows
