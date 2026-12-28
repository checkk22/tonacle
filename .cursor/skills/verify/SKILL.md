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

`verify` builds the binary designated by `TONACLE_BIN` (default `dist/stub/cli.js`), then runs typecheck, ESLint, and the harness. Later slices point `TONACLE_BIN` at the real server entrypoint — do not import vault internals from tests.

Ready signal for a live server: `--ready-file` contains `{"port":N,"baseUrl":"http://127.0.0.1:N"}`.

## Doctor

- `node -v` ≥ 22
- `test -f "${TONACLE_BIN:-dist/stub/cli.js}"` after `npm run build`
- `npm run typecheck` and `npm run lint` exit 0

## Drive

Harness only: `harness/scenarios/*.test.ts` through external surfaces in `harness/lib/contract.ts` (admin CLI, `POST /ingest`, MCP Streamable HTTP `/mcp`, direct reads of `*.db`). Never `import` from `stub/` or future vault packages.

Scenarios stay marked `test.fails` until the matching product slice lands **and** the marker is removed in the same change.

## Evidence

A slice is done only with the **full stdout/stderr of `npm run verify`** attached (or linked). Typecheck and lint must be green; each unfinished scenario must appear as an expected failure. Do not declare done from typecheck alone.

## Cleanup

Harness workspaces live under the OS temp dir (`tonacle-harness-*`) and are removed by each test's `stop()`. Do not kill unrelated processes.

## Helpers

| Command | Purpose |
| --- | --- |
| `npm run verify` | typecheck + lint + harness |
| `npm run harness` | vitest scenarios only |
| `TONACLE_BIN=./path/to/bin npm run verify` | swap stub for real binary |
