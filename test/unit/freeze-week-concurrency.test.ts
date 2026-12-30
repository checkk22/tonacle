/** Two product serve processes on one data dir: same frozen week, no parasitic denial. */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAggregatePayload } from "../../harness/lib/aggregate.js";
import { runTonacle } from "../../harness/lib/cli.js";
import { HEALTH_TOOL } from "../../harness/lib/contract.js";
import { assertCallOk } from "../../harness/lib/expect-opaque-denial.js";
import { healthAggregatePolicy, writePolicyFile } from "../../harness/lib/fixtures.js";
import { callToolCaptured, connectMcp, type McpSession } from "../../harness/lib/mcp.js";
import { startServer, type RunningServer } from "../../harness/lib/server.js";
import { createWorkspace, type HarnessWorkspace } from "../../harness/lib/workspace.js";

const ARGS = { metric: "heart_rate" };

describe("freezeWeek two serve processes", () => {
  let ws: HarnessWorkspace;
  let a: RunningServer;
  let b: RunningServer;
  const clients: McpSession[] = [];

  beforeEach(async () => {
    process.env["TONACLE_BIN"] = "dist/src/cli.js";
    ws = createWorkspace();
    a = await startServer({
      dataDir: ws.dataDir,
      masterKeyFile: ws.masterKeyFile,
      readyFile: path.join(ws.root, "ready-a.json"),
    });
    b = await startServer({
      dataDir: ws.dataDir,
      masterKeyFile: ws.masterKeyFile,
      readyFile: path.join(ws.root, "ready-b.json"),
    });
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close();
    await a.stop();
    await b.stop();
    ws.cleanup();
  });

  it("returns the stored snapshot everywhere and never an opaque denial under load", async () => {
    const five = [0, 1, 2, 3, 4].map((i) => `2024-11-0${4 + i}T08:00:00Z,heart_rate,10`);
    const file = path.join(ws.root, "import.csv");
    writeFileSync(file, `occurred_at,metric,value\n${five.join("\n")}\n`, { mode: 0o600 });
    const imported = await runTonacle([
      "admin", "import-csv",
      "--data-dir", ws.dataDir,
      "--master-key-file", ws.masterKeyFile,
      "--domain", "health",
      "--source", "csv-watch",
      "--sensitivity", "secret",
      "--file", file,
    ]);
    expect(imported.code).toBe(0);

    const policyFile = writePolicyFile(
      ws.root,
      healthAggregatePolicy({ granularity: "week", max_sensitivity: "secret" }),
    );
    const minted = await runTonacle([
      "admin", "mint-mcp-token",
      "--data-dir", ws.dataDir,
      "--master-key-file", ws.masterKeyFile,
      "--policy-file", policyFile,
      "--json",
    ]);
    expect(minted.code).toBe(0);
    const token = (JSON.parse(minted.stdout) as { token: string }).token;

    const mcpA = await connectMcp(a.baseUrl, token);
    const mcpB = await connectMcp(b.baseUrl, token);
    clients.push(mcpA, mcpB);

    const read = async (mcp: McpSession) => {
      const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
      assertCallOk(call);
      const series = (call.result as { structuredContent?: { buckets?: unknown[] } })
        .structuredContent?.buckets;
      expect(Array.isArray(series) && series.length === 1).toBe(true);
      return parseAggregatePayload({ structuredContent: series?.[0] });
    };

    const sixth = path.join(ws.root, "late.csv");
    writeFileSync(sixth, "occurred_at,metric,value\n2024-11-09T08:00:00Z,heart_rate,100\n", {
      mode: 0o600,
    });

    const lateImport = runTonacle([
      "admin", "import-csv",
      "--data-dir", ws.dataDir,
      "--master-key-file", ws.masterKeyFile,
      "--domain", "health",
      "--source", "csv-watch",
      "--sensitivity", "secret",
      "--file", sixth,
    ]);

    const burst = await Promise.all([
      ...Array.from({ length: 8 }, () => read(mcpA)),
      ...Array.from({ length: 8 }, () => read(mcpB)),
      lateImport,
    ]);
    const late = burst[burst.length - 1] as { code: number | null };
    expect(late.code).toBe(0);

    const payloads = burst.slice(0, 16) as Array<{ count: number; avg: number; bucket: string }>;
    const first = payloads[0];
    expect(first).toBeDefined();
    for (const p of payloads) {
      expect(p).toEqual(first);
    }
    expect(first?.bucket).toBe("2024-W45");
    expect(first?.count === 5 || first?.count === 6).toBe(true);

    const afterA = await read(mcpA);
    const afterB = await read(mcpB);
    expect(afterA).toEqual(first);
    expect(afterB).toEqual(first);
  });
});
