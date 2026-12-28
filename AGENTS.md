# Agent notes (tonacle)

## Verification first

Do not declare a vault slice done without the full output of `npm run verify`. See `.cursor/skills/verify/SKILL.md`.

## Tranche 0 contracts

Product types live under `src/contracts/`. Module boundaries:

- Domains (`src/domains/*`) must not import each other (ESLint `no-restricted-imports`, merged with harness/SQLite bans).
- SQLite (`better-sqlite3-multiple-ciphers`) only under `src/storage`; `node:sqlite` banned; no `import()` / `require` / `createRequire` in `src/**`; `linterOptions.noInlineConfig: true`.
- Harness stays black-box: no imports of `src/` or `stub/`.
- Shared frozen values (`CLOSED_DOMAINS`, `AGGREGATE_FIELDS`, opaque denial, HKDF salt/domain/auditInfo) are proven equal to `harness/lib/contract.ts` by `test/unit/harness-contract-equality.test.ts`.
- Impossibility proofs: `src/contracts/__type_tests__/*` (`@ts-expect-error`).
- Capability tokens: per-request `VerifiedToken` bound to `RequestId` — no cache API on the port.
- Soft-delete only: tombstones; physical `DELETE` / `INSERT OR REPLACE` on `records` rejected by triggers (`recursive_triggers=ON`).
- `audit_entries` is append-only (UPDATE/DELETE/REPLACE triggers + `recursive_triggers=ON` at every open).

## On-disk crypto / ATTACH

- Engine: `better-sqlite3-multiple-ciphers` with `pragma cipher='sqlcipher'`
- Keys: HKDF-SHA256(ikm=master_utf8, salt=`tonacle-v1-salt`, length=32):
  - domain: info=`tonacle-domain:${domain}`
  - audit.db SQLCipher: info=`tonacle-audit-hmac` (harness crypto-probe aligned)
  - audit chain HMAC: info=`tonacle-audit-chain-hmac` (product-distinct; 6 keys total)
- **ATTACH:** the binding does **not** expose `sqlite3_set_authorizer` or `sqlite3_limit(SQLITE_LIMIT_ATTACHED)` (`MAX_ATTACHED=10` is compile-time). Defense is a **sealed handle** (`SealedSqlCipherDb`): the raw `Database` never leaves `src/storage`; there is no arbitrary SQL / `loadExtension` / `VACUUM INTO` surface. Regex guards are forbidden.
- Test-only re-derivation uses the known harness master passphrase from `contract.ts`

## Mistake classes → enforcement

| Class | Enforcement |
| --- | --- |
| Declaring done without verify | Skill + CI `verify` workflow |
| Green scenario without removing expected-fail marker | `scenarioTest` / `test.fails`; unexpected pass fails harness |
| `.only` / `.skip` / bracket bypass in harness | ESLint `no-restricted-syntax` + `noInlineConfig` |
| Opaque deny checked via SDK-prefixed message only | Capture raw JSON-RPC/`data:` SSE bodies; strict equality to `OPAQUE_PERMISSION_DENIED` |
| Denial accepted as any thrown parse / `toThrow` | `expectOpaqueDenial` requires `call.ok === false` + opaque envelope; ESLint bans `toThrow*`, `.rejects`, `try/catch` in `harness/scenarios/**` |
| Opaque wire denial with extra keys / MCP-prefixed message | Exact `{code,message,data}` + `{code}` data; raw HTTP/SSE never stripped; only client SDK may strip literal `MCP error -32000: ` once |
| Aggregate schema substring checks | `parseAggregatePayload` requires exact `Object.keys === AGGREGATE_FIELDS` |
| ATTACH via comment/prepare/prototype | Sealed handle + attack tests |
| Audit REPLACE bypassing DELETE trigger | `recursive_triggers=ON` + BEFORE INSERT exists-id abort |
| Sensitivity downgrade via UPDATE | SQL trigger + `SENSITIVITY_FLOOR` + FlooredSensitivity brand |
| Cross-domain module import / eslint-disable | Merged domain rules + `noInlineConfig` + fixtures |
| Mutation suite-fail without hitting target | `verify.mjs` parses vitest JSON; each mutant must fail its target scenario for the expected reason |
| Hardcoding stub in CI over `TONACLE_BIN` | `verify.yml` leaves `TONACLE_BIN` unset; `verify.mjs` respects it |

Fixture vaults under `harness/fixtures/vaults/` are test doubles only — never ship them as the product vault.

## Deferred to Tranche 1 (do not implement in T0)

- Force `SENSITIVITY_FLOOR` inside storage `insertRecord` at the SQLite layer (not only typed `FlooredSensitivity`).
- Require `RequestId`-bound `VerifiedToken` on `AggregateQuery` end-to-end in the MCP gateway.
