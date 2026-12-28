---
name: verify
description: "Drive tonacle black-box via the frozen harness (CLI, HTTP ingest, real MCP SDK, on-disk DBs). Use before declaring any vault slice done."
---

# Verify tonacle

## Launch

```bash
npm ci
npm run verify
```

`verify` builds binaries, then runs typecheck, ESLint, **unit tests** (contracts equality, `@ts-expect-error` inventory, SQLCipher migrations, lint boundary fixtures), the harness against the stub (scenarios marked `test.fails` / `scenarioTest`), the **conformant fixture vault** with `TONACLE_EXPECT_PASS=1`, and a **mutation matrix** of non-conformant fixtures.

`TONACLE_BIN` designates the binary under test. If unset, `verify` uses `dist/stub/cli.js` for the expected-failure pass. Mutation / conformant passes set `TONACLE_BIN` themselves — do not hardcode the stub in CI over those steps.

Ready signal: `--ready-file` contains `{"port":N,"baseUrl":"http://127.0.0.1:N"}`.

## Doctor

- `node -v` ≥ 22
- After `npm run build`: stub + `dist/harness/fixtures/vaults/conformant/cli.js` exist
- `npm run typecheck` and `npm run lint` exit 0

## Drive

Black-box only: `harness/scenarios/*.test.ts` via `TONACLE_BIN`. Never import vault product modules. Fixture vaults under `harness/fixtures/vaults/` are **test doubles**, not the product.

`scenarioTest` uses `test.fails` unless `TONACLE_EXPECT_PASS=1`.

## Evidence

A slice is done only with the **full stdout/stderr of `npm run verify`**. Conformant must pass; each mutant must fail the suite; stub scenarios stay expected-red.

## Cleanup

Harness workspaces under OS temp (`tonacle-harness-*`) are removed by `stop()`.

## Helpers

| Command | Purpose |
| --- | --- |
| `npm run verify` | full gate including mutation matrix |
| `TONACLE_BIN=./path npm run harness` | single binary |
| `TONACLE_EXPECT_PASS=1 TONACLE_BIN=dist/harness/fixtures/vaults/conformant/cli.js npm run harness` | expect green |
