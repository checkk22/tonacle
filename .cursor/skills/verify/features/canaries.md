# Output canaries

## Sub-features

- No `CANARY_SECRET`, IBAN, `raw_notes`, raw tokens, or master passphrase in stdout/stderr/HTTP/MCP/audit.db

## How to get to it (user POV)

Any operator-visible channel after ingest + MCP exercise.

## Driving it with the harness

`harness/scenarios/c-canaries.test.ts` plus per-scenario `canaryCheck()`.

## Gotchas

Mint CLI stdout intentionally returns tokens — that channel is excluded; server/audit/error channels are not.

Every raw MCP response body is scanned in full at the end of each vault session (`mcp.raw`). SSE bodies may contain only `event: message`, `data:` and empty lines.
