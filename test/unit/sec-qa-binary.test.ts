/** Security guarantees proven against the real binary: spawned process, real MCP client. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAggregatePayload } from "../../harness/lib/aggregate.js";
import { runTonacle } from "../../harness/lib/cli.js";
import { HEALTH_TOOL, type IngestEvent } from "../../harness/lib/contract.js";
import { deriveAuditKey } from "../../harness/lib/crypto-probe.js";
import { assertCallOk, expectOpaqueDenial } from "../../harness/lib/expect-opaque-denial.js";
import { healthAggregatePolicy, writePolicyFile } from "../../harness/lib/fixtures.js";
import { ingestEvent } from "../../harness/lib/ingest.js";
import { callToolCaptured, connectMcp, type McpSession } from "../../harness/lib/mcp.js";
import {
  bootVaultSession,
  mintDomainIngestToken,
  mintHealthAggregateToken,
  type VaultSession,
} from "../../harness/lib/session.js";
import { openSqlCipher } from "../../harness/lib/sqlcipher.js";
import { McpPolicySchema } from "../../src/contracts/policy.js";
import { deriveControlKey } from "../../src/storage/sqlcipher.js";

const ARGS = { metric: "heart_rate" };
let session: VaultSession;
let ingestToken: string;
const clients: McpSession[] = [];

beforeEach(async () => {
  process.env["TONACLE_BIN"] = "dist/src/cli.js";
  session = await bootVaultSession();
  ingestToken = (await mintDomainIngestToken(session, "health", "source-x")).token;
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  await session.stop();
});

async function seed(n: number, sensitivity: IngestEvent["sensitivity"] = "secret") {
  for (let i = 0; i < n; i++) {
    const res = await ingestEvent(session.server.baseUrl, ingestToken, {
      domain: "health",
      source: "source-x",
      sensitivity,
      occurred_at: "2026-01-01T00:00:00Z",
      metrics: { heart_rate: 60 + i },
    });
    expect(res.status).toBeLessThan(300);
  }
}

async function connect(token: string) {
  const mcp = await connectMcp(session.server.baseUrl, token);
  clients.push(mcp);
  return mcp;
}

async function expectCount(mcp: McpSession, count: number) {
  const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
  assertCallOk(call);
  expect(parseAggregatePayload(call.result).count).toBe(count);
}

/** The whole raw body must be the opaque envelope, so no data can ride along. */
async function expectDenied(mcp: McpSession, args: Record<string, unknown> = ARGS) {
  const call = await callToolCaptured(mcp, HEALTH_TOOL, args);
  expectOpaqueDenial(call);
  expect(mcp.rawResponseBodies.at(-1)).toBe(call.rawHttpBody);
}

function execOnDisk(file: string, derive: (master: string) => Buffer, sql: string) {
  const master = readFileSync(session.ws.masterKeyFile, "utf8").trim();
  const db = openSqlCipher(path.join(session.ws.dataDir, file), derive(master));
  db.exec(sql);
  db.close();
}

describe("security guarantees on the product binary", () => {
  it('refuses aggregate_only without "value" in allowed_fields', async () => {
    const policy = healthAggregatePolicy({ allowed_fields: ["tags"] });
    expect(McpPolicySchema.safeParse(policy).success).toBe(false);
    expect(McpPolicySchema.safeParse({ ...policy, mode: "filtered" }).success).toBe(true);

    const { dataDir, masterKeyFile, root } = session.ws;
    const minted = await runTonacle([
      "admin", "mint-mcp-token", "--data-dir", dataDir, "--master-key-file", masterKeyFile,
      "--policy-file", writePolicyFile(root, policy), "--json",
    ]);
    expect(minted.code).not.toBe(0);
    expect(minted.stderr + minted.stdout).toContain("invalid MCP policy");

    // A stored grant without "value" is refused on a real MCP call too.
    await seed(5);
    const mcp = await connect((await mintHealthAggregateToken(session)).token);
    await expectCount(mcp, 5);
    execOnDisk("control.db", deriveControlKey,
      `UPDATE tokens SET grant_json = json_set(grant_json, '$.allowed_fields', json('["tags"]')) WHERE kind = 'mcp'`);
    await expectDenied(mcp);
  });

  it("filters by max_sensitivity before applying min_bucket_size", async () => {
    await seed(4, "secret");
    await seed(1, "top_secret");
    const capped = await connect((await mintHealthAggregateToken(session, { max_sensitivity: "secret" })).token);
    const uncapped = await connect((await mintHealthAggregateToken(session)).token);
    await expectCount(uncapped, 5);
    await expectDenied(capped);
    await seed(1, "secret");
    await expectCount(capped, 5);
  });

  it("returns no data when the audit.db write fails", async () => {
    await seed(5);
    const mcp = await connect((await mintHealthAggregateToken(session)).token);
    await expectCount(mcp, 5);
    execOnDisk("audit.db", deriveAuditKey,
      "CREATE TRIGGER fail_write BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(ABORT, 'write failed'); END");
    await expectDenied(mcp);
    execOnDisk("audit.db", deriveAuditKey, "DROP TRIGGER fail_write");
    await expectCount(mcp, 5);
  });

  it("accepts only the metric argument", async () => {
    await seed(5);
    const mcp = await connect((await mintHealthAggregateToken(session)).token);
    const [tool] = (await mcp.client.listTools()).tools;
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(["metric"]);
    expect(tool?.inputSchema["additionalProperties"]).toBe(false);
    await expectCount(mcp, 5);
    for (const extra of [{ since: "2020-01-01T00:00:00Z" }, { until: "2030-01-01T00:00:00Z" }, { window: "1h" }, { min_bucket_size: 1 }]) {
      await expectDenied(mcp, { ...ARGS, ...extra });
    }
  });
});
