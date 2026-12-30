/** Security guarantees proven against the real binary: spawned process, real MCP client. */
import { chmodSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAggregatePayload } from "../../harness/lib/aggregate.js";
import { expectAuditChainValid } from "../../harness/lib/audit.js";
import { runTonacle } from "../../harness/lib/cli.js";
import { HEALTH_TOOL, OPAQUE_PERMISSION_DENIED, type IngestEvent } from "../../harness/lib/contract.js";
import { deriveAuditKey } from "../../harness/lib/crypto-probe.js";
import { assertCallOk, expectOpaqueDenial } from "../../harness/lib/expect-opaque-denial.js";
import { healthAggregatePolicy, writePolicyFile } from "../../harness/lib/fixtures.js";
import { ingestEvent } from "../../harness/lib/ingest.js";
import { callToolCaptured, connectMcp, type McpSession } from "../../harness/lib/mcp.js";
import { startServer, waitForServeExit } from "../../harness/lib/server.js";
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
let seedSeq = 0;
const clients: McpSession[] = [];

beforeEach(async () => {
  process.env["TONACLE_BIN"] = "dist/src/cli.js";
  session = await bootVaultSession();
  ingestToken = (await mintDomainIngestToken(session, "health", "source-x")).token;
  seedSeq = 0;
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  await session.stop();
});

async function seed(n: number, sensitivity: IngestEvent["sensitivity"] = "secret", base = 60, day = "2026-01-01") {
  for (let i = 0; i < n; i++) {
    const occurred_at = new Date(Date.parse(`${day}T00:00:00.000Z`) + seedSeq * 1000).toISOString();
    seedSeq += 1;
    const res = await ingestEvent(session.server.baseUrl, ingestToken, {
      domain: "health",
      source: "source-x",
      sensitivity,
      occurred_at,
      metrics: { heart_rate: base + i },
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
    // SQLite journal I/O failure during serve is a desync: opaque reply then LIFO stop.
    const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
    expect(call.ok).toBe(false);
    await waitForServeExit(session.server);
    expect(session.server.stderr).toContain("audit tip or count desynchronized");
    execOnDisk("audit.db", deriveAuditKey, "DROP TRIGGER fail_write");
    await restart();
    await expectCount(await connect((await mintHealthAggregateToken(session)).token), 5);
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

async function restart() {
  for (const c of clients.splice(0)) await c.close();
  await session.server.stop();
  rmSync(session.ws.readyFile);
  session.server = await startServer(session.ws);
}

describe("leak hardening on the product binary", () => {
  it("publishes aggregates in strides aligned on the server grid", async () => {
    const read = async (mcp: McpSession) => {
      const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
      assertCallOk(call);
      return parseAggregatePayload(call.result);
    };
    await seed(5);
    const { token } = await mintHealthAggregateToken(session);
    const coarse = await connect((await mintHealthAggregateToken(session, { min_bucket_size: 6 })).token);
    await expectDenied(coarse);
    const mcp = await connect(token);
    const first = await read(mcp);
    expect(first).toEqual({ count: 5, avg: 62, bucket: "all" });

    // Backdated points still come last: order follows insertion.
    await seed(4, "secret", 500, "2020-01-01");
    expect(await read(mcp)).toEqual(first);
    await restart();
    expect(await read(await connect(token))).toEqual(first);

    await seed(1, "secret", 500, "2020-01-01");
    const fine = await connect(token);
    expect((await read(fine)).count).toBe(10);
    await seed(6);
    expect((await read(fine)).count).toBe(15);
    const other = await connect((await mintHealthAggregateToken(session, { min_bucket_size: 6 })).token);
    expect((await read(other)).count).toBe(10);
  });

  it("requires max_sensitivity at mint and in stored grants", async () => {
    const policy = { ...healthAggregatePolicy(), max_sensitivity: undefined } as never;
    expect(McpPolicySchema.safeParse(policy).success).toBe(false);
    const { dataDir, masterKeyFile, root } = session.ws;
    const minted = await runTonacle([
      "admin", "mint-mcp-token", "--data-dir", dataDir, "--master-key-file", masterKeyFile,
      "--policy-file", writePolicyFile(root, policy), "--json",
    ]);
    expect(minted.code).not.toBe(0);
    expect(minted.stderr).toContain("invalid MCP policy");

    await seed(5);
    const mcp = await connect((await mintHealthAggregateToken(session)).token);
    await expectCount(mcp, 5);
    execOnDisk("control.db", deriveControlKey,
      "UPDATE tokens SET grant_json = json_remove(grant_json, '$.max_sensitivity') WHERE kind = 'mcp'");
    await expectDenied(mcp);
  });

  it("refuses sliding window fields at mint (not_before is absolute)", async () => {
    const sliding = { ...healthAggregatePolicy(), window_weeks: 4 };
    expect(McpPolicySchema.safeParse(sliding).success).toBe(false);
    const { dataDir, masterKeyFile, root } = session.ws;
    const file = writePolicyFile(root, sliding as never, "sliding-window.json");
    const minted = await runTonacle([
      "admin", "mint-mcp-token", "--data-dir", dataDir, "--master-key-file", masterKeyFile,
      "--policy-file", file, "--json",
    ]);
    expect(minted.code).not.toBe(0);
    expect(minted.stderr + minted.stdout).toContain("invalid MCP policy");
  });

  it("audits every refusal of an identified token", async () => {
    const { token, token_id } = await mintHealthAggregateToken(session);
    const denies = async () => (await expectAuditChainValid(session.ws)).entries
      .filter((e) => e.decision === "deny" && e.token_id === token_id).length;
    const post = (body: string, headers: Record<string, string> = {}, route = "/mcp") =>
      fetch(session.server.baseUrl + route, {
        method: "POST",
        body,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...headers,
        },
      });
    const rpc = (method: string, params: object = {}) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    const refusals: Array<() => Promise<Response>> = [
      () => post(rpc("resources/list")),
      () => post(rpc("initialize")),
      () => post("not json"),
      () => post("[]"),
      () => post(rpc("ping"), { accept: "text/plain" }),
      () => post(rpc("ping"), { origin: "http://evil.test" }),
      () => post("x".repeat(70_000)),
      () => post("{}", {}, "/nope"),
      () => post("{}", {}, "/ingest"),
    ];
    refusals.push(async () => {
      execOnDisk("control.db", deriveControlKey, "UPDATE tokens SET grant_json = '{' WHERE kind = 'mcp'");
      return post(rpc("tools/call", { name: HEALTH_TOOL, arguments: ARGS }));
    }, () => post(rpc("tools/list")));

    let expected = 0;
    for (const refuse of refusals) {
      const res = await refuse();
      if (expected === 0) expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, error: OPAQUE_PERMISSION_DENIED });
      expect(await denies(), `refusal #${expected}`).toBe(++expected);
    }
  });

  it("restricts the data directory and database files to the owner", async () => {
    const dir = session.ws.dataDir;
    const files = () => readdirSync(dir).map((f) => path.join(dir, f));
    const mode = (f: string) => statSync(f).mode & 0o777;
    expect(files().length).toBeGreaterThanOrEqual(6);
    for (const f of files()) expect(mode(f)).toBe(0o600);

    execOnDisk("audit.db", deriveAuditKey, "PRAGMA journal_mode=WAL"); // keeps sidecars on disk
    chmodSync(dir, 0o755);
    for (const f of files()) chmodSync(f, 0o644);
    await restart();
    expect(mode(dir)).toBe(0o700);
    expect(readdirSync(dir)).toContain("audit.db-wal");
    for (const f of files()) expect(mode(f)).toBe(0o600);
  });
});
