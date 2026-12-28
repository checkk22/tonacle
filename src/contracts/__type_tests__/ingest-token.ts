import type { IngestCapabilityToken, McpCapabilityToken } from "../tokens.js";

// Missing domain — must not type-check as IngestCapabilityToken
const missingDomain = {
  kind: "ingest" as const,
  token_id: "t1",
  token_hash: "abc",
  source: "source-x",
  allowed_kinds: ["metric"] as ["metric"],
  allowed_tags: [] as string[],
  expires_at: "2099-01-01T00:00:00Z",
  revoked: false,
};

// @ts-expect-error ingest token requires domain
const bad: IngestCapabilityToken = missingDomain;
void bad;

// MCP token must not be assignable where ingest is required
declare function needsIngest(t: IngestCapabilityToken): void;
declare const mcp: McpCapabilityToken;
// @ts-expect-error MCP capability token is not an ingest token
needsIngest(mcp);
