# Agent notes (tonacle)

## Verification first

Do not declare a vault slice done without the full output of `npm run verify`. See `.cursor/skills/verify/SKILL.md`.

## No backward compatibility (until real data)

Nobody uses tonacle with real data yet. **Do not preserve backward compatibility** and **do not write data migrations** for older on-disk layouts or contracts. Break contracts and edit existing SQL schemas in place (`001_*.sql`, etc.) instead of stacking additive migrations or compatibility shims. This rule holds until the first release that stores real personal data.

## Tranche 1 — product vault

Product binary: `dist/src/cli.js` (`tonacle serve` / `tonacle admin`). Implements the ports in `src/contracts/` under `src/vault/` and `src/storage/domains.ts`.

- Scope: kind `metric`, policy mode `aggregate_only` only (`filtered` refused at mint). `aggregate_only` requires `"value"` in `allowed_fields`, required `max_sensitivity`, required `granularity` (`all` | `week`), required non-empty bounded `allowed_metrics` (strict names), and required absolute `not_before` that is Monday `00:00:00.000` UTC (zod; mid-week bounds rejected; accepted instants are years 0001–9999; mint error proposes the next Monday ISO when that Monday is still in range). Optional absolute exclusive `not_after` (same Monday rule, strictly after `not_before`; points with `ts >= not_after` hidden). Optional typed sliding window `window: { kind: "sliding_weeks", weeks: 1..52 }` — week granularity only (refused by type and at mint for `all`); covers closed weeks exclusive of `not_after` (or current ISO week Monday); `not_before` remains the absolute floor. Legacy unknown keys like `window_weeks` stay rejected by `.strict()`. Aggregate tool args are only `{ metric }` (strict); unknown metrics → opaque deny + audited `deny`; `tools/list` never enumerates DB metrics. Published `all` aggregates use `count`/`avg`/`bucket` only (no `min`/`max`), on strides of at least `min_bucket_size` aligned to the server grid (`DEFAULT_MIN_BUCKET_SIZE`). Week mode publishes closed ISO UTC weeks only (current week omitted); per-week sensitivity + `not_before` / `not_after` / sliding filter, then threshold; a week that qualifies is published in full and frozen under `(metric, week, max_sensitivity, min_bucket_size, not_before)` so late points never change it. Freeze is `BEGIN IMMEDIATE` (busy_timeout) and the published payload is always the stored row. `frozen_weeks` is `WITHOUT ROWID` and append-only (UPDATE/DELETE/REPLACE triggers, same pattern as `audit_entries`). At open, an existing non-empty domain, audit, or control file is checked read-only before any migration or chmod: its `sqlite_schema` must match the current migrations exactly (including `frozen_weeks` WITHOUT ROWID, the audit triggers, and `tokens_no_unrevoke`). Internal names are an explicit allowlist (`sqlite_sequence`, `sqlite_stat1`–`sqlite_stat4`, `sqlite_autoindex_*` via `GLOB`), never `LIKE 'sqlite_%'`. Migrations apply only to an empty database. A mismatch refuses to open, says recreating the folder erases its data, and points at `tonacle admin import-csv` (Apple Health import is not shipped yet; README). No data migration. `admin verify-audit` still reads the HMAC chain when the three audit triggers were dropped, opens `audit.db` read-only without chmod, and refuses any other schema difference, including an added trigger or view. Every other open refuses a missing audit trigger. Internal `sqlite_autoindex_*` objects are ignored only when `type='index' AND sql IS NULL`; `sqlite_stat1`–`sqlite_stat4` only when the table SQL matches exactly.
- Admin `import-csv`: strict `occurred_at,metric,value`; domain/source/sensitivity from flags; all-or-nothing; one transaction with the audit row written before commit; `UNIQUE (source, metric, occurred_at)` in `import_keys` is shared by CSV, Apple Health, MQTT, and `/ingest`. The first writer of a key occupies it. Same value and effective sensitivity → skip; any other difference → fail (no in-place update). Output `{imported,skipped,excluded_frozen}` where `excluded_frozen` counts newly stored points excluded for at least one policy (ISO week already frozen under some key); a token that has not yet frozen that week can still publish them. `/ingest` applies `METRIC_NAME_RE` and stores `occurred_at` as canonical UTC after the same strict ISO-8601 check. Every `/ingest` event (all metrics, allow audit, and control.db anchor advance) is one `importRecords` transaction — rolled back entirely if audit or anchor fails (HTTP 500, zero rows). Source names are NFKC+trim+lowercase and must match `[a-z0-9._-]` **before** the import key and the `(domain, source)` conflict budget are built. Import keys are built server-side from `(token.domain, canonical token.source, metric, occurred_at)`. A conflict on any metric refuses the whole event (HTTP 409 `{"error":"CONFLICT","index","metric"}` — never the stored value; deny audited as `ingest:conflict:<token_id>`; zero rows). Rights refusals stay opaque 403. Rejected-batch existing-key touches (same-value skips before the conflict, plus the conflict) increment an in-memory `(domain, source)` hit counter shared by all ingest tokens for that canonical source; accepted batches (including pure duplicate replays) do not. After more than 10 hits in a rolling hour every write for that `(domain, source)` gets 429 until older hits age out (restart clears; exceedance audited once per window as `ingest:conflict_rate_limited:<domain>:<source>:n=…`). Source `apple-health` is reserved (audited deny) outside Apple Health import, including lookalikes `apple_health`, `apple.health`, and `applehealth` after dropping `.`, `_`, and `-`.
- Admin `import-apple-health` `<export.xml|export.zip>` (no `--source`; vault source is always `apple-health`): streaming sax parse (no full-file buffer); iOS internal HealthData DTD (ELEMENT/ATTLIST only) accepted when bounded and free of ENTITY/SYSTEM/PUBLIC/%/`<?`; other DTD/ENTITY refused (XXE / billion laughs); closed HealthKit→metric/unit/sensitivity map (metrics pass `METRIC_NAME_RE`); unknown types/units ignored and counted by type (Map, ≤256 keys + `__other__`); invalid dates / non-finite / non-decimal values rejected and counted by reason; domain `health`; sensitivity from the map (+ floor); cumulative metrics (`steps`, `sleep_minutes`, `active_energy`) become one noon-UTC point per closed local day (sleep = wake day); point metrics stay per sample; source dedupe Apple Watch → other non-phone wearable (Garmin/Oura/Whoop, most samples) → iPhone last (`watch` | `other_wearable` | `phone`, device model first then sourceName), grouped by `(metric, local day, source)` with no record list; two streaming passes inside one prepared-statement transaction; closed days only (`localDay` < min(ExportDate, today UTC); ExportDate required, unique, offset within ±14:00, not after now+5 min; last day before ExportDate closed only if ExportDate is after that day's end in the sample timezone); same `import_keys` uniqueness as CSV; derived daily totals origin-tagged in `derived_daily_points` with `export_at` (newer ExportDate advances `export_at` even when the value is unchanged; only origin-tagged rows may be replaced; older/equal → `stale_export_skipped` unless `--allow-older-export`, which never overrides a raw point → `manual_point_kept`); point metrics conflict; source `apple-health` reserved outside AH import; caps 2 GiB / 1e6 retained mapped records; zip only `export.xml` or `apple_health_export/export.xml` (single match, entry cap); report includes `manual_point_kept`, `forced_older`, and `excluded_days` by reason; audit `admin:import-apple-health` plus `replaced=N` and `allow-older-export:forced=N` written in `beforeCommit`.
- Tokens: CSPRNG raw secrets, **hashed only** in SQLCipher `control.db` (HKDF info `tonacle-control`, 7th key). Expiration + revocation checked on every request (no cache); cross-process revoke is visible. Expired MCP reads → opaque deny + audited `deny`. Admin `rotate-token`: parse policy first, then mint+revoke in one `control.db` transaction with a single audit row `admin:rotate-token:{"from","to"}` written inside that transaction (rollback if audit fails); refuses revoked or expired source tokens.
- HTTP: loopback bind only (`127.0.0.1`, `::1`); body capped at 64 KiB; Host/Origin checks; stateless MCP Streamable HTTP (official SDK) with JSON responses, one `<domain>_aggregate` tool per domain. Wire denial is exactly the opaque envelope (no `MCP error` prefix). Internal MCP errors → opaque denial. Audit is written before any data return; audit failure yields no data.
- Sensitivity floor enforced in storage `insertRecord` **and** SQLite (`002_domain_floor.sql`: immutable `sensitivity_floor`, fail-closed INSERT/UPDATE triggers). Empty domain files apply `001_domain.sql`, the floor, and the schema check in one IMMEDIATE transaction, so an interrupt leaves an empty file that the next open reinitializes.
- A vault on disk is the complete set of six initialized DBs (`health.db`, `finance.db`, `home.db`, `docs.db`, `audit.db`, `control.db`) with valid schemas. Admin/import/serve on an existing incomplete tree refuse with the missing-file list and never recreate a missing DB. Only `serve` creates, and only in an absent or totally empty directory. Empty stubs count as missing. Refuse paths before any `chmod` so a rejected dir keeps its original mode (e.g. 0755).
- Audit append commits `audit.db` first, then advances `audit_anchor` (`entry_count`, `tip_hmac`, non-decreasing `reset_count`) in `control.db`. The two files cannot share a transaction. Open always requires the HMAC of entry `anchor.entry_count` (or `GENESIS` when count is 0) to equal `anchor.tip_hmac`. A crash can leave a verified chain ahead of the anchor; open catches up only when that prefix tip still matches, the suffix is authentic, and the gap is at most `MAX_ANCHOR_RECOVER` (2 — including from a 0/`GENESIS` anchor; enough for a single crash between audit commit and anchor write, plus one spare, without accepting a long forged tail). An anchor write failure fences every further audited operation until restart. During `serve`, each audit write also checks tip/count against the process expectation; a desync refuses the write (HTTP 500, nothing committed), logs on stderr, and stops via the existing LIFO teardown. `verify-audit` never creates files, never chmods, and opens `control.db`, `audit.db`, and domain DBs read-only. Deleting `control.db` does not reseed an empty anchor unless the vault is entirely new (no domain file and no `audit.db`); otherwise open refuses. **Threat model:** the anchor protects against an attacker *without* the master key who can delete, truncate, replace, or roll back vault files. It does *not* protect history against someone who has the master key and disk access — that would need an external witness. Limit: a coherent old `audit.db` + `control.db` pair from the same cold snapshot is accepted without such a witness. Declared recovery: `tonacle admin reset-audit --acknowledge-loss` (master key, refuses while `serve` holds an exclusive Linux `flock` on the data directory; missing `--data-dir` is `data dir not found` before any lock; incomplete vault refused) archives the previous `audit.db` as `audit.db.broken-<UTC>` (0600; fails if the target exists) and starts a new chain with a permanent `audit_reset` entry that records the archive SHA-256, entry count, first broken index or reason, expected anchor count/tip, and `previous_audit_reset_hmac` (HMAC of the previous `audit_reset` entry, read before archive; not a deleted row id), and advances `reset_count`; undeclared loss stays refused. Missing or non-launchable `flock` → `serve lock unavailable` (util-linux `--nonblock` exit 1 is the only busy signal); failed serve lock leaves no orphan data-dir.
- `AggregateQuery` requires a `RequestId`-bound `VerifiedToken` end-to-end in the MCP gateway (generic type binding plus a runtime check that the token was issued for that request).

## Module boundaries (unchanged from T0)

Product types live under `src/contracts/`. Module boundaries:

- Domains (`src/domains/*`) must not import each other (ESLint `no-restricted-imports`, merged with harness/SQLite bans).
- SQLite (`better-sqlite3-multiple-ciphers`) only under `src/storage`; `node:sqlite` banned; no `import()` / `require` / `createRequire` in `src/**`; `linterOptions.noInlineConfig: true`.
- Harness stays black-box: no imports of `src/` or product internals.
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
  - audit chain HMAC: info=`tonacle-audit-chain-hmac` (product-distinct)
  - control.db SQLCipher: info=`tonacle-control` (**7 keys total**)
- **ATTACH:** the binding does **not** expose `sqlite3_set_authorizer` or `sqlite3_limit(SQLITE_LIMIT_ATTACHED)` (`MAX_ATTACHED=10` is compile-time). Defense is a **sealed handle** (`SealedSqlCipherDb`): the raw `Database` never leaves `src/storage`; there is no arbitrary SQL / `loadExtension` / `VACUUM INTO` surface. Regex guards are forbidden.
- Test-only re-derivation uses the known harness master passphrase from `contract.ts`

## Mistake classes → enforcement

| Class | Enforcement |
| --- | --- |
| Declaring done without verify | Skill + CI `verify` workflow |
| Scenario left in expected-fail mode | `scenarioTest` always requires a pass; no expected-fail switch |
| `.only` / `.skip` / bracket bypass in harness | ESLint `no-restricted-syntax` + `noInlineConfig` |
| Opaque deny checked via SDK-prefixed message only | Capture raw JSON-RPC/`data:` SSE bodies; strict equality to `OPAQUE_PERMISSION_DENIED` |
| Denial accepted as any thrown parse / `toThrow` | `expectOpaqueDenial` requires `call.ok === false` + opaque envelope; scenarios use the closed surface below |
| Opaque wire denial with extra keys / MCP-prefixed message | Exact root `{jsonrpc,id,error}` + `{code,message,data}` + `{code}` data; raw HTTP/SSE never stripped; only client SDK may strip literal `MCP error -32000: ` once |
| Canary hidden outside parsed MCP results | Every full raw body scanned at the end of `withVaultSession`; SSE allowlist (`event: message`, `data:`, empty lines) |
| Aggregate schema substring checks | `parseAggregatePayload` requires exact `Object.keys === AGGREGATE_FIELDS` |
| ATTACH via comment/prepare/prototype | Sealed handle + attack tests |
| Audit REPLACE bypassing DELETE trigger | `recursive_triggers=ON` + BEFORE INSERT exists-id abort |
| Sensitivity downgrade via UPDATE / below-floor INSERT | SQL triggers + `SENSITIVITY_FLOOR` + FlooredSensitivity brand |
| Cross-domain module import / eslint-disable | Merged domain rules + `noInlineConfig` + fixtures |
| Mutation suite-fail without hitting target | `scripts/mutation-matrix.mjs` declares each mutant’s detecting scenarios; `run-mutants.mjs` / CI shards parse vitest JSON and require the expected reason |
| Hardcoding a binary in CI over `TONACLE_BIN` | `verify.yml` leaves `TONACLE_BIN` unset; `verify.mjs` defaults to product `dist/src/cli.js` |

## Closed scenario surface

Threat model: an agent that weakens a scenario by accident. Someone who edits the config is out of scope.

Covered by lint and `verify`:
- `harness/scenarios/**` imports only `harness/lib/scenario.ts` (no dynamic import). Only `JSON` and `undefined` are allowed as globals.
- Its runner never forwards the Vitest context, and its assertion helpers throw on failure.
- In scenarios: no `try`, `.catch`, `.then`, object destructuring, or computed access other than a numeric literal.
- In `harness/lib/**`: `try` only in `lifecycle.ts`, `mcp.ts`, `outcome.ts`; no `.catch`, `.then`, `toThrow*`, `.rejects`; only `scenario-test.ts` imports Vitest.
- Across `harness/**`: `no-floating-promises` (`ignoreVoid: false`), `no-misused-promises`, `noInlineConfig`, `.ts` files only.

Not covered:
- Edits to `eslint.config.js`, `scripts/`, the lint fixture test, or a weakened helper exported by `scenario.ts`.
- A deleted, skipped (`if`, early `return`) or vacuous assertion, and a promise stored but never awaited.
- Deliberate indirection, such as `x.constructor`, `.onerror` on the raw MCP client or child process, `Promise.allSettled` in `harness/lib`, or misuse of the internal `probeOutcome`.

Fixture vaults under `harness/fixtures/vaults/` are test doubles only — never ship them as the product vault.

## Deferred prerequisites

- Before exposing deletion: aggregate groups must be frozen at insert time (week freezes cover published week buckets only; tombstones after freeze remain a differentiation risk).

## Tranche 2 — MQTT ingest bridge

- Optional `--mqtt-config` on `serve`: client-only (no embedded broker). Credentials required in config fields (never in `broker.url`); open with `O_NOFOLLOW|O_NONBLOCK` (ELOOP → « symlinks refused », EACCES → « config not readable »), then `fstat` the open descriptor: `S_ISREG` (FIFO refused), mode `0600` (group/other denied), owner = current user. `O_NOFOLLOW` only protects the final path element. Optional `broker.ca` PEM read once at bridge startup with the same path trust (`O_NOFOLLOW` + `S_ISREG` + `0600`/owner) for private-CA / self-signed LAN `mqtts://`. `mqtts://` mandatory when the broker host is not loopback.
- Subscriptions: discriminated union `kind: "metric" | "state"`, stable `id`, exact topics (no `+`/`#`, no `\p{Cc}`/`\p{Cf}`/`\p{Zl}`/`\p{Zp}`), `domain` in `CLOSED_DOMAINS`, names via `METRIC_NAME_RE`, sensitivity, source; metric names, series names and state values share one predicate that refuses `prototype` and every own name on `Object.prototype`; optional per-sub `max_rejects_per_window` / `max_accepts_per_window` / `window_ms` (min 1000). Metric payload `{value}` (or JSON path `field: "a.b"`); state payload `{value}` against a closed `values` list (≤64). Payload ≤ 4 KiB. `occurred_at` is reception time (same-ms bursts advance 1 ms so import_keys stay unique). Unknown state strings are rejected (`unknown_state`) and never stored. Persist via `import_keys`; allow-audit only when `imported === 1` (skip must not write allow). Store and allow-audit share one transaction. `/ingest` matches: allow-audit only when `imported > 0`.
- Subscribe only declared topics (never `#`). Tonacle never publishes. Reject `packet.retain` (audited `retained`). Audits reference `sub:<id>` only — never the raw topic. Over-quota drops flush one `mqtt:rate_limited:sub:<id>:n=<count>` at window end. A reject/flushWindow audit failure must not take down `serve` and must store nothing. Retain refusals and quota overflows write at most one stderr line per reason per window across all subscriptions, plus one summary line (`topic` via `JSON.stringify` then `\u2028`/`\u2029` escape, `reason`, sub `id`, `+N supprimés`); the raw topic never enters the audit. Global stderr window is `max(60_000, max subscription window_ms)` — it does not shrink to a sub's `window_ms: 1000`.
- State MCP: kinds `state`, granularity `week` required at mint; published payload is `{value,count,bucket}` per closed ISO UTC week, subject to `min_bucket_size` / `not_before` / `not_after` / sliding weeks / `aggregate_only`. Never the raw sequence or timestamps.
  - Un état rare (alarme, absence courte) fait disparaître toute sa semaine.
  - Ce qui est garanti : ni le nombre ni l'heure de l'état rare ne sortent.
  - Ce qui n'est pas garanti : sur un capteur à cadence fixe, une semaine masquée signale qu'un état rare s'est produit — ne jamais écrire qu'une absence est invisible.
  - Pour plus de semaines visibles : baisser `min_bucket_size` en connaissance de cause, ou se limiter aux métriques.
- Conflict budget `(domain, source)` applies to MQTT: during a block, messages of that source are rejected (`conflict_blocked`), counted, and stderr-limited. First 429 of each window is audited. HTTP 429 carries `Retry-After` (seconds). On trip, one stderr line names domain, source, and window-end ISO UTC (rate-limited).
- Trust model: QoS 0 (losses possible); the only MQTT barrier is the broker per-topic write ACL; any authorized MQTT client can spoof `source`. The first writer of `(source, metric, occurred_at)` occupies the key. Late-point counter out of scope; week-freeze invariants unchanged.

## Out of scope (later tranches)

- Documents, blobs, FTS, OS keyring, Argon2id, kill switch.
- Brand-specific CSV mappings, JSON imports, column remapping.
- Policy mode `filtered` (refused at mint in T1).
