# Architecture (Tranche 0)

Tonacle is a sovereign personal-data vault with an MCP gateway. This tranche freezes **contracts only** (types, module boundaries, SQLCipher migrations). No HTTP/MCP business logic yet.

## Module map

```mermaid
flowchart TB
  subgraph contracts["src/contracts — frozen types"]
    Domain
    Records
    Policy
    Tokens
    Keys
    Audit
    Denial
    Ports
  end

  subgraph domains["src/domains — isolated"]
    health
    finance
    home
    docs
  end

  subgraph storage["src/storage — sole SQLite access"]
    DomainDb["DomainDb&lt;D&gt; branded handles"]
    Migrate["migrations SQLCipher"]
    Sqlcipher["openSqlCipher + ATTACH deny"]
  end

  subgraph harness["harness — black box"]
    Scenarios
    ContractH["harness/lib/contract.ts"]
  end

  Ports --> DomainDb
  Ports --> Keys
  Ports --> Audit
  health -.->|forbidden| finance
  finance -.->|forbidden| health
  domains --> contracts
  storage --> contracts
  Scenarios -->|TONACLE_BIN only| Stub["stub / future vault bin"]
  ContractH -.->|equality test| Domain
```

## Boundaries

| From | May import | Must not |
| --- | --- | --- |
| `src/domains/<d>` | `src/contracts`, same domain | other domains, SQLite driver |
| `src/storage` | `src/contracts`, `better-sqlite3-multiple-ciphers` | domains, harness, stub |
| `src/contracts` | zod, other contracts | harness, stub, SQLite |
| `harness/**` | harness only | `src/**`, stub |

## On-disk layout

- `health.db` / `finance.db` / `home.db` / `docs.db` — SQLCipher, HKDF per domain, `records` + `metric_points` + `tombstones`
- `audit.db` — separate file, `audit_entries` append-only (UPDATE/DELETE/REPLACE triggers + `recursive_triggers=ON`), HMAC-SHA256 chain (key info `tonacle-audit-chain-hmac`, distinct from SQLCipher `tonacle-audit-hmac`)
- Storage returns only `SealedSqlCipherDb` (raw better-sqlite3 handle never escapes `src/storage`; ATTACH unreachable)

## Next tranche

Tranche 1 implements ports: HTTP ingest, MCP gateway, token mint/revoke, policy evaluator.
