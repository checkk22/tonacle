#!/usr/bin/env bash
# Reproducible MCP client proof against the Docker vault.
# Requires: Docker, docker compose, Node ≥22, npm ci (pins mcp-remote).
# Exit non-zero on any mismatch.
# Optional: --mutant-broad-token (must exit 1 once synthetic steps are imported).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
if [[ ! -d node_modules/mcp-remote || ! -d node_modules/@modelcontextprotocol/sdk ]]; then
  echo "missing deps — run: npm ci" >&2
  exit 1
fi
exec node scripts/prove-mcp-clients.mjs "$@"
