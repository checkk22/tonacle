# Architecture (Tranche 1)

Tonacle is a sovereign personal-data vault with an MCP gateway. Tranche 1 ships the real `tonacle` binary: HTTP ingest, MCP aggregate_only reads, hashed tokens in `control.db`, HMAC audit chain, revocation.

## Module map

```mermaid
flowchart TB
  subgraph cli["src/cli — serve / admin"]
    Serve
    Admin
  end

  subgraph server["src/vault — loopback HTTP + MCP"]
    IngestHTTP["POST /ingest"]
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
  IngestHTTP --> Ingest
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

- `health.db` / `finance.db` / `home.db` / `docs.db` — SQLCipher, HKDF per domain, `records` + `metric_points` + `tombstones` + `sensitivity_floor`
- `audit.db` — append-only HMAC-SHA256 chain (key info `tonacle-audit-chain-hmac`)
- `control.db` — hashed capability tokens only (HKDF info `tonacle-control`)
- Storage returns only `SealedSqlCipherDb` (raw better-sqlite3 handle never escapes `src/storage`)

## Request flow

- `POST /ingest`: the bearer token is verified, then each entry of `metrics` becomes one `metric` record. The optional `payload` is stored with `raw_notes`, which is never exposed.
- `POST /mcp`: stateless. Each request gets its own SDK server and a fresh token verification. `<domain>_aggregate` accepts only `{ "metric": string }`. The `allow` audit row is written before the result is returned; any failure becomes the opaque denial.
- Ingest tokens expire after 30 days unless `--expires-at` is given. A key file must have mode `0600`.

## Scope (T1)

- Kind `metric`, mode `aggregate_only` only
- Out of scope: documents, blobs, FTS, MQTT, imports, OS keyring, Argon2id, kill switch, `filtered` policies
