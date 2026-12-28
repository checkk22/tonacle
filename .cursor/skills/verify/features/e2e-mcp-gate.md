# End-to-end MCP gate

## Sub-features

- Ingest health (≥ `min_bucket_size`) and finance events via HTTP + ingest tokens
- Mint aggregate_only MCP token for health
- Real `@modelcontextprotocol/sdk` client over Streamable HTTP
- Revocation

## How to get to it (user POV)

Operator starts `tonacle serve` with a data dir and `--master-key-file`, mints tokens with `tonacle admin`, points an MCP host at `/mcp`.

## Driving it with the harness

`harness/scenarios/a-e2e.test.ts` — black-box only.

## Gotchas

Stub refuses ingest/MCP; keep `test.fails` until the vault implements the contract.
