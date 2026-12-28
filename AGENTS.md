# Agent notes (tonacle)

## Verification first

Do not declare a vault slice done without the full output of `npm run verify`. See `.cursor/skills/verify/SKILL.md`.

## Tranche 0 contracts

Product types live under `src/contracts/`. Module boundaries:

- Domains (`src/domains/*`) must not import each other (ESLint `no-restricted-imports`).
- SQLite (`better-sqlite3-multiple-ciphers`) only under `src/storage`.
- Harness stays black-box: no imports of `src/` or `stub/`.
- Shared frozen values (`CLOSED_DOMAINS`, `AGGREGATE_FIELDS`, opaque denial, HKDF) are proven equal to `harness/lib/contract.ts` by `test/unit/harness-contract-equality.test.ts`.
- Impossibility proofs: `src/contracts/__type_tests__/*` (`@ts-expect-error`).
- Capability-token ports document **no cache** for revocation / `expires_at` checks.
- Soft-delete only: tombstones; physical `DELETE` on `records` is rejected by trigger.
- `audit_log` is append-only (UPDATE/DELETE triggers).

## Mistake classes → enforcement

| Class | Enforcement |
| --- | --- |
| Declaring done without verify | Skill + CI `verify` workflow |
| Green scenario without removing expected-fail marker | `scenarioTest` / `test.fails`; unexpected pass fails harness |
| `.only` / `.skip` / bracket bypass in harness | ESLint `no-restricted-syntax` + `noInlineConfig` |
| `const t = test; t.skip(...)` alias bypass | ESLint bans importing `test`/`it` from vitest outside `scenario-test.ts` |
| Opaque deny checked via SDK-prefixed message only | Capture raw JSON-RPC/`data:` SSE bodies; strict equality to `OPAQUE_PERMISSION_DENIED` |
| Aggregate schema substring checks | `parseAggregatePayload` requires exact `Object.keys === AGGREGATE_FIELDS` |
| Ingest 2xx without storage passes A | A is e2e with MCP exact aggregate witness |
| Constant-zero aggregate passes B2 | Positive witness requires exact count/avg/min/max from known series |
| Audit “invalid” via crash/non-JSON | `parseAuditVerifyOutput` + frozen `{ok:false,reason:"chain_broken"}` |
| Byte-flip / product admin audit mutate | Harness mutates `audit.db` via SQLCipher file access (`mutateAuditViaFile`); no product `harness-audit-mutate` |
| SHA-256 audit without HMAC accepted | verify-audit always HMAC-checks; mutate `rewrite-sha256-no-hmac` |
| False encryption proof via proprietary `TON1` / header-only | SQLCipher (`better-sqlite3-multiple-ciphers`, `cipher=sqlcipher`); B2 asserts no plaintext header + cross-domain key open fails |
| Shared domain key passes B2 | Mutant `shared-domain-key`; `assertDistinctDomainKeys` opens each DB with another domain's HKDF key |
| B6 source mismatch mistaken for domain isolation | B6 cross-domain uses `{...financeEvent, source:"source-x"}`; mutant `ingest-cross-domain` |
| Mutation suite-fail without hitting target | `verify.mjs` parses vitest JSON; each mutant must fail its target scenario for the expected reason |
| Canary leak via extra schema field | Mutant `canary-leak` puts canary in allowed `bucket` field |
| Hardcoding stub in CI over `TONACLE_BIN` | `verify.yml` leaves `TONACLE_BIN` unset; `verify.mjs` respects it |
| Cross-domain module import | ESLint domain `no-restricted-imports` + lint fixture test |
| SQLite outside storage | ESLint + lint fixture test |
| Empty MCP `kinds` / unknown `allowed_fields` | Type nonempty tuple + zod `.nonempty()` / path check |
| Non-opaque denial constructible | Branded `OpaquePermissionDenied` + `@ts-expect-error` |

## On-disk crypto (harness contract)

- Engine: `better-sqlite3-multiple-ciphers` with `pragma cipher='sqlcipher'`
- Keys: HKDF-SHA256(ikm=master_utf8, salt=`tonacle-v1-salt`, info=`tonacle-domain:${domain}`|`tonacle-audit-hmac`, length=32) → `pragma key="x'<64-hex>'"`
- Info strings: `src/contracts/keys.ts` `HKDF` (equality-tested against harness `CRYPTO`)
- ATTACH denied via SQLite authorizer on product opens
- Test-only re-derivation uses the known harness master passphrase from `contract.ts`

Fixture vaults under `harness/fixtures/vaults/` are test doubles only — never ship them as the product vault.
