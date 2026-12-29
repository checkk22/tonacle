/**
 * Sécu QA gates against the real product binary (spawned process + real MCP).
 * Included in `npm run test:unit` / `npm run verify`.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mutateAuditViaFile } from "../../harness/lib/audit.js";
import { runTonacle } from "../../harness/lib/cli.js";
import { HEALTH_TOOL, OPAQUE_PERMISSION_DENIED } from "../../harness/lib/contract.js";
import { expectOpaqueDenial } from "../../harness/lib/expect-opaque-denial.js";
import {
  healthAggregatePolicy,
  healthEventsWithCanary,
  writePolicyFile,
} from "../../harness/lib/fixtures.js";
import { ingestEvent } from "../../harness/lib/ingest.js";
import { callToolCaptured, connectMcp } from "../../harness/lib/mcp.js";
import {
  bootVaultSession,
  mintDomainIngestToken,
  mintHealthAggregateToken,
  type VaultSession,
} from "../../harness/lib/session.js";

const DENIED = OPAQUE_PERMISSION_DENIED;

let session: VaultSession | undefined;

afterEach(async () => {
  await session?.stop();
  session = undefined;
});

async function seedHealth(n: number, sensitivity: "secret" | "top_secret" = "secret") {
  if (!session) throw new Error("no session");
  const ingest = await mintDomainIngestToken(session, "health", "source-x");
  for (const ev of healthEventsWithCanary(n)) {
    const res = await ingestEvent(session.server.baseUrl, ingest.token, {
      ...ev,
      sensitivity,
    });
    expect(res.status).toBeLessThan(300);
  }
  return ingest;
}

describe("Sécu QA — product binary", () => {
  it('refuses aggregate_only without "value" in allowed_fields (mint)', async () => {
    session = await bootVaultSession();
    const policyFile = writePolicyFile(
      session.ws.root,
      healthAggregatePolicy({ allowed_fields: ["tags"] }),
      "tags-only.json",
    );
    const minted = await runTonacle(
      [
        "admin",
        "mint-mcp-token",
        "--data-dir",
        session.ws.dataDir,
        "--master-key-file",
        session.ws.masterKeyFile,
        "--policy-file",
        policyFile,
        "--json",
      ],
      { timeoutMs: 10_000 },
    );
    expect(minted.code).not.toBe(0);
  });

  it("filters by max_sensitivity before the min_bucket threshold (4 visible + 1 above → opaque)", async () => {
    session = await bootVaultSession();
    await seedHealth(4, "secret");
    await seedHealth(1, "top_secret");

    const { token } = await mintHealthAggregateToken(session, {
      max_sensitivity: "secret",
      min_bucket_size: 5,
    });
    const mcp = await connectMcp(session.server.baseUrl, token, session.rawMcpBodies);
    const call = await callToolCaptured(mcp, HEALTH_TOOL, { metric: "heart_rate" });
    await mcp.close();
    expectOpaqueDenial(call);
    expect(call.raw).not.toMatch(/"count"\s*:/);
  });

  it("returns no data when audit.db append fails after external mutation", async () => {
    session = await bootVaultSession();
    await seedHealth(5, "secret");
    const { token } = await mintHealthAggregateToken(session);

    const ok = await connectMcp(session.server.baseUrl, token, session.rawMcpBodies);
    const before = await callToolCaptured(ok, HEALTH_TOOL, { metric: "heart_rate" });
    expect(before.ok).toBe(true);
    // Create a deny row so truncate-tail has material, then break the chain on disk.
    expectOpaqueDenial(await callToolCaptured(ok, "finance_aggregate", { metric: "x" }));
    await ok.close();

    mutateAuditViaFile(
      { dataDir: session.ws.dataDir, masterKeyFile: session.ws.masterKeyFile },
      "truncate-tail",
    );

    const mcp = await connectMcp(session.server.baseUrl, token, session.rawMcpBodies);
    const call = await callToolCaptured(mcp, HEALTH_TOOL, { metric: "heart_rate" });
    await mcp.close();
    expectOpaqueDenial(call);
    expect(call.raw).not.toMatch(/"avg"\s*:/);
    if (call.rawHttpBody !== undefined) {
      expect(JSON.parse(call.rawHttpBody)).toMatchObject({
        error: DENIED,
      });
    }
  });

  it("rejects extra aggregate tool arguments (time window) with opaque denial", async () => {
    session = await bootVaultSession();
    await seedHealth(5, "secret");
    const { token } = await mintHealthAggregateToken(session);
    const mcp = await connectMcp(session.server.baseUrl, token, session.rawMcpBodies);

    const ok = await callToolCaptured(mcp, HEALTH_TOOL, { metric: "heart_rate" });
    expect(ok.ok).toBe(true);

    const denied = await callToolCaptured(mcp, HEALTH_TOOL, {
      metric: "heart_rate",
      since: "2020-01-01T00:00:00Z",
      until: "2030-01-01T00:00:00Z",
    });
    expectOpaqueDenial(denied);
    await mcp.close();
  });
});
