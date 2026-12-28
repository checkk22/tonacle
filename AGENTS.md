# Agent notes (tonacle)

## Verification first

Do not declare a vault slice done without the full output of `npm run verify`. See `.cursor/skills/verify/SKILL.md`.

## Mistake classes → enforcement

| Class | Enforcement |
| --- | --- |
| Declaring done without verify | Skill + CI `verify` workflow |
| Green scenario without removing expected-fail marker | `scenarioTest` / `test.fails`; unexpected pass fails harness |
| `.only` / `.skip` / bracket bypass in harness | ESLint `no-restricted-syntax` + `noInlineConfig` |
| Opaque deny checked via SDK-prefixed message only | `assertOpaquePermissionDenied` strips prefix; B3 compares raw HTTP bodies |
| Aggregate schema substring checks | `parseAggregatePayload` requires exact `Object.keys === AGGREGATE_FIELDS` |
| Ingest 2xx without storage passes A | A is e2e with MCP exact aggregate witness |
| Constant-zero aggregate passes B2 | Positive witness requires exact count/avg/min/max from known series |
| Audit “invalid” via crash/non-JSON | `parseAuditVerifyOutput` + frozen `{ok:false,reason:"chain_broken"}` |
| Byte-flip audit tamper instead of logical rows | `admin harness-audit-mutate` ops |
| SHA-256 audit without HMAC accepted | verify-audit always HMAC-checks; mutate `rewrite-sha256-no-hmac` |
| False encryption proof via `health.equals(finance)` | `assertHealthKeyCannotOpenFinance` |
| Hardcoding stub in CI over `TONACLE_BIN` | `verify.yml` leaves `TONACLE_BIN` unset; `verify.mjs` respects it |

Fixture vaults under `harness/fixtures/vaults/` are test doubles only — never ship them as the product vault.
