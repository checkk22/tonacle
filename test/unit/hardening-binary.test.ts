/** Hardening gates against the real product binary (spawned process + MCP). */
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseAggregatePayload } from "../../harness/lib/aggregate.js";
import { expectAuditChainValid } from "../../harness/lib/audit.js";
import { mintMcpToken, runTonacle } from "../../harness/lib/cli.js";
import { HEALTH_TOOL, type IngestEvent } from "../../harness/lib/contract.js";
import { assertCallOk, expectOpaqueDenial } from "../../harness/lib/expect-opaque-denial.js";
import { healthAggregatePolicy, writePolicyFile } from "../../harness/lib/fixtures.js";
import { ingestEvent } from "../../harness/lib/ingest.js";
import { callToolCaptured, connectMcp, type McpSession } from "../../harness/lib/mcp.js";
import { startServer } from "../../harness/lib/server.js";
import { openSqlCipher } from "../../harness/lib/sqlcipher.js";
import { createWorkspace, type HarnessWorkspace } from "../../harness/lib/workspace.js";
import { McpPolicySchema } from "../../src/contracts/policy.js";
import { deriveControlKey } from "../../src/storage/sqlcipher.js";

const ARGS = { metric: "heart_rate" };
let ws: HarnessWorkspace | undefined;
let server: Awaited<ReturnType<typeof startServer>> | undefined;
let ingestToken = "";
const clients: McpSession[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  await server?.stop();
  server = undefined;
  ws?.cleanup();
  ws = undefined;
});

async function boot(precreateDataDirMode?: number) {
  process.env["TONACLE_BIN"] = "dist/src/cli.js";
  ws = createWorkspace();
  if (precreateDataDirMode !== undefined) {
    mkdirSync(ws.dataDir, { recursive: true, mode: precreateDataDirMode });
    chmodSync(ws.dataDir, precreateDataDirMode);
  }
  server = await startServer({
    dataDir: ws.dataDir,
    masterKeyFile: ws.masterKeyFile,
    readyFile: ws.readyFile,
  });
  const minted = await runTonacle([
    "admin",
    "mint-ingest-token",
    "--data-dir",
    ws.dataDir,
    "--master-key-file",
    ws.masterKeyFile,
    "--domain",
    "health",
    "--source",
    "source-x",
    "--json",
  ]);
  expect(minted.code).toBe(0);
  ingestToken = (JSON.parse(minted.stdout) as { token: string }).token;
}

async function seed(n: number, sensitivity: IngestEvent["sensitivity"] = "secret") {
  if (!server) throw new Error("no server");
  for (let i = 0; i < n; i++) {
    const res = await ingestEvent(server.baseUrl, ingestToken, {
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
  if (!server) throw new Error("no server");
  const mcp = await connectMcp(server.baseUrl, token);
  clients.push(mcp);
  return mcp;
}

async function mint(overrides: Parameters<typeof healthAggregatePolicy>[0] = {}) {
  const policyFile = writePolicyFile(ws!.root, healthAggregatePolicy(overrides));
  return mintMcpToken({
    dataDir: ws!.dataDir,
    masterKeyFile: ws!.masterKeyFile,
    policyFile,
  });
}

describe("hardening on the product binary", () => {
  it("publishes aggregates only on min_bucket_size strides (anti-differentiation)", async () => {
    await boot();
    await seed(5);
    const { token } = await mint({ min_bucket_size: 5 });
    const mcp = await connect(token);
    const read = async (session: McpSession) => {
      const call = await callToolCaptured(session, HEALTH_TOOL, ARGS);
      assertCallOk(call);
      return parseAggregatePayload(call.result);
    };
    const at5 = await read(mcp);
    expect(at5.count).toBe(5);
    expect(at5.bucket).toBe("all");

    await seed(1); // 6 visible — still the first plateau
    const at6 = await read(mcp);
    expect(at6).toEqual(at5);

    await seed(4); // 10 visible — next plateau
    const at10 = await read(mcp);
    expect(at10.count).toBe(10);
    expect(at10).not.toEqual(at5);

    // Survives restart: same plateau from stable insertion order.
    await mcp.close();
    clients.length = 0;
    await server!.stop();
    server = await startServer({
      dataDir: ws!.dataDir,
      masterKeyFile: ws!.masterKeyFile,
      readyFile: path.join(ws!.root, "ready2.json"),
    });
    const again = await connect(token);
    expect(await read(again)).toEqual(at10);

    // Cross-policy: stride-10 cannot isolate fewer than the server grid of 5.
    const coarse = await connect((await mint({ min_bucket_size: 10 })).token);
    const fine = await connect((await mint({ min_bucket_size: 5 })).token);
    await seed(5); // 15 visible
    const c = await read(coarse);
    const f = await read(fine);
    expect(c.count).toBe(10);
    expect(f.count).toBe(15);
    expect(f.count - c.count).toBeGreaterThanOrEqual(5);
  });

  it("requires max_sensitivity at mint and refuses a stored policy without it", async () => {
    await boot();
    const incomplete = {
      domains: ["health"],
      kinds: ["metric"],
      allowed_fields: ["value"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      expires_at: "2099-01-01T00:00:00Z",
    };
    expect(McpPolicySchema.safeParse(incomplete).success).toBe(false);
    const missing = path.join(ws!.root, "no-cap.json");
    writeFileSync(missing, `${JSON.stringify(incomplete, null, 2)}\n`);
    const minted = await runTonacle([
      "admin",
      "mint-mcp-token",
      "--data-dir",
      ws!.dataDir,
      "--master-key-file",
      ws!.masterKeyFile,
      "--policy-file",
      missing,
      "--json",
    ]);
    expect(minted.code).not.toBe(0);

    await seed(5);
    const { token } = await mint();
    const mcp = await connect(token);
    assertCallOk(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
    const master = readFileSync(ws!.masterKeyFile, "utf8").trim();
    const db = openSqlCipher(path.join(ws!.dataDir, "control.db"), deriveControlKey(master));
    db.exec(
      `UPDATE tokens SET grant_json = json_remove(grant_json, '$.max_sensitivity') WHERE kind = 'mcp'`,
    );
    db.close();
    expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
    const audit = await expectAuditChainValid({
      dataDir: ws!.dataDir,
      masterKeyFile: ws!.masterKeyFile,
    });
    expect(audit.entries.some((e) => e.decision === "deny")).toBe(true);
  });

  it("audits deny for invalid grant_json and unknown MCP methods", async () => {
    await boot();
    await seed(5);
    const { token, token_id } = await mint();
    const mcp = await connect(token);
    assertCallOk(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));

    const before = await expectAuditChainValid({
      dataDir: ws!.dataDir,
      masterKeyFile: ws!.masterKeyFile,
    });
    const res = await fetch(`${server!.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "resources/list",
        params: {},
      }),
    });
    const body = (await res.json()) as { error?: unknown };
    expect(body.error).toEqual({
      code: -32000,
      message: "PERMISSION_DENIED",
      data: { code: "PERMISSION_DENIED" },
    });
    const after = await expectAuditChainValid({
      dataDir: ws!.dataDir,
      masterKeyFile: ws!.masterKeyFile,
    });
    const denies = (entries: { decision: string; token_id: string }[]) =>
      entries.filter((e) => e.decision === "deny" && e.token_id === token_id).length;
    expect(denies(after.entries)).toBe(denies(before.entries) + 1);

    const master = readFileSync(ws!.masterKeyFile, "utf8").trim();
    const db = openSqlCipher(path.join(ws!.dataDir, "control.db"), deriveControlKey(master));
    db.exec(`UPDATE tokens SET grant_json = '{"not":"a policy"}' WHERE token_id = '${token_id}'`);
    db.close();
    expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
    const final = await expectAuditChainValid({
      dataDir: ws!.dataDir,
      masterKeyFile: ws!.masterKeyFile,
    });
    expect(denies(final.entries)).toBeGreaterThan(denies(after.entries));
  });

  it("enforces dataDir 0700 and database files 0600", async () => {
    await boot(0o755);
    expect(statSync(ws!.dataDir).mode & 0o777).toBe(0o700);
    await seed(1);
    await fetch(`${server!.baseUrl}/ingest`, { method: "POST", body: "{}" });
    for (const name of readdirSync(ws!.dataDir)) {
      expect(statSync(path.join(ws!.dataDir, name)).mode & 0o777).toBe(0o600);
    }
  });
});
