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

`verify` builds binaries, then runs typecheck, ESLint, **unit tests**, the harness against the **product** binary (`dist/src/cli.js`), the **conformant fixture vault**, and a **mutation matrix** of non-conformant fixtures.

`TONACLE_BIN` designates the binary under test. If unset, `verify` uses `dist/src/cli.js`. Mutation / conformant passes set `TONACLE_BIN` themselves — do not hardcode a fixture path in CI over the product step.

Ready signal: `--ready-file` contains `{"port":N,"baseUrl":"http://127.0.0.1:N"}`.

## Doctor

- `node -v` ≥ 22
- After `npm run build`: `dist/src/cli.js` + `dist/harness/fixtures/vaults/conformant/cli.js` exist
- `npm run typecheck` and `npm run lint` exit 0

## Drive

Black-box only: `harness/scenarios/*.test.ts` via `TONACLE_BIN`. Never import vault product modules. Fixture vaults under `harness/fixtures/vaults/` are **test doubles**, not the product.

`scenarioTest` expects pass by default. Set `TONACLE_EXPECT_FAIL=1` only for deliberate red runs.

## Evidence

A slice is done only with the **full stdout/stderr of `npm run verify`**. Product and conformant must pass; each mutant must fail the suite for its target reason.

## Cleanup

Harness workspaces under OS temp (`tonacle-harness-*`) are removed by `stop()`.

## Helpers

| Command | Purpose |
| --- | --- |
| `npm run verify` | full gate including mutation matrix |
| `TONACLE_BIN=./path npm run harness` | single binary |
| `TONACLE_BIN=dist/harness/fixtures/vaults/conformant/cli.js npm run harness` | conformant fixture |
