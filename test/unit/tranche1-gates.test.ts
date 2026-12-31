import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLOSED_DOMAINS } from "../../src/contracts/domain.js";
import { SENSITIVITY_FLOOR } from "../../src/contracts/sensitivity.js";
import type { AggregateQuery } from "../../src/contracts/ports.js";
import { deriveDomainKey, openSqlCipher } from "../../src/storage/sqlcipher.js";
import { MAX_BODY_BYTES, startServer } from "../../src/vault/http.js";
import { freshRequestId, openVault, type Vault } from "../../src/vault/vault.js";

const MASTER = Buffer.from("unit-test-master");
const policy = {
  domains: ["health"],
  kinds: ["metric"],
  allowed_fields: ["value"],
  mode: "aggregate_only",
  min_bucket_size: 5,
  max_sensitivity: "top_secret" as const,
  granularity: "all" as const,
  expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  allowed_metrics: ["steps"],
  not_before: "1969-12-29T00:00:00Z",
};
const DENIED = { code: -32000, message: "PERMISSION_DENIED", data: { code: "PERMISSION_DENIED" } };

let dir: string;
let vault: Vault;
let server: Awaited<ReturnType<typeof startServer>> | undefined;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "tonacle-t1-"));
  vault = openVault(dir, MASTER);
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  vault.close();
  rmSync(dir, { recursive: true, force: true });
});

async function seed(n = 5) {
  const db = await vault.store.open("health");
  for (let i = 0; i < n; i++) {
    await vault.store.insertRecord(db, {
      kind: "metric",
      id: `r${i}`,
      sensitivity: "public",
      source: "s",
      occurred_at: "2026-01-01T00:00:00Z",
      fields: { metric: "steps", value: i, ts: "2026-01-01T00:00:00Z" },
    });
  }
}

async function mcp(token: string, method: string, params: object) {
  server ??= await startServer(vault, "127.0.0.1", 0);
  const res = await fetch(`${server.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
  expect(res.headers.get("content-type")).toBe("application/json");
  return (await res.json()) as { result?: unknown; error?: unknown };
}
const call = (token: string) =>
  mcp(token, "tools/call", { name: "health_aggregate", arguments: { metric: "steps" } });

describe("tokens", () => {
  it("rejects a token once it expires, including one verified earlier", async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const { token } = vault.tokens.mintMcp({ ...policy, expires_at: expiresAt });
    const at = (iso: string) => vault.tokens.verifyMcpToken(token, new Date(iso), freshRequestId());
    expect(await at(new Date(Date.parse(expiresAt) - 1_000).toISOString())).not.toBeNull();
    expect(await at(expiresAt)).toBeNull();

    const ingest = vault.tokens.mintIngest("health", "s", "2099-01-01T00:00:00Z");
    const later = new Date("2099-01-02T00:00:00Z");
    expect(await vault.tokens.verifyIngestToken(ingest.token, later, freshRequestId())).toBeNull();
  });

  it("sees a revocation made through another connection", async () => {
    const { token, token_id } = vault.tokens.mintMcp(policy);
    const verify = () => vault.tokens.verifyMcpToken(token, new Date(), freshRequestId());
    expect(await verify()).not.toBeNull();
    const other = openVault(dir, MASTER);
    other.tokens.revoke(token_id);
    other.close();
    expect(await verify()).toBeNull();
  });

  it("refuses a filtered policy at mint", () => {
    expect(() => vault.tokens.mintMcp({ ...policy, mode: "filtered" })).toThrow(/filtered/);
  });
});

describe("sensitivity floor", () => {
  it("is enforced by SQLite in every domain file", () => {
    for (const domain of CLOSED_DOMAINS) {
      const db = openSqlCipher(path.join(dir, `${domain}.db`), deriveDomainKey(MASTER, domain));
      const row = {
        id: "x",
        kind: "metric",
        sensitivity: "public",
        source: "s",
        occurred_at: "t",
        payload_json: "{}",
        created_at: "t",
        tombstoned_at: null,
      };
      expect(() => db.insertRecord(row)).toThrow(/below domain floor/);
      expect(() => db.insertRecord({ ...row, sensitivity: "bogus" })).toThrow(/below domain floor/);
      db.insertRecord({ ...row, sensitivity: SENSITIVITY_FLOOR[domain].metric });
      db.close();
    }
  });

  it("is applied by insertRecord", async () => {
    await seed(1);
    const db = vault.store.handle("health");
    expect(vault.store.metricStats(db, "steps", ["public"], "1969-12-29T00:00:00.000Z").count).toBe(0);
    expect(vault.store.metricStats(db, "steps", ["secret"], "1969-12-29T00:00:00.000Z").count).toBe(1);
  });
});

describe("aggregate binding", () => {
  it("rejects a VerifiedToken from another request or a forged one", async () => {
    await seed();
    const { token } = vault.tokens.mintMcp(policy);
    const requestId = freshRequestId();
    const verified = await vault.tokens.verifyMcpToken(token, new Date(), requestId);
    if (!verified) throw new Error("expected token");
    const q: AggregateQuery = { requestId, verified, db: vault.store.handle("health"), metric: "steps", min_bucket_size: 5 };
    expect(await vault.aggregate.aggregate(q)).toMatchObject({ count: 5 });
    expect(await vault.aggregate.aggregate({ ...q, requestId: freshRequestId() })).toBeNull();
    expect(await vault.aggregate.aggregate({ ...q, verified: { ...verified } })).toBeNull();
  });
});

describe("server", () => {
  it("refuses non-loopback binds without container opt-in", async () => {
    await expect(startServer(vault, "0.0.0.0", 0)).rejects.toThrow(/container-bind-any/);
    await expect(startServer(vault, "::", 0)).rejects.toThrow(/::/);
    for (const bind of ["192.168.1.10", "example.com", ""]) {
      await expect(startServer(vault, bind, 0)).rejects.toThrow(/http-bind/);
    }
  });

  it("refuses 0.0.0.0 with publicPort but without container detection", async () => {
    await expect(
      startServer(vault, "0.0.0.0", 0, {
        publicPort: 8787,
        containerBindAny: true,
        inContainer: false,
      }),
    ).rejects.toThrow(/outside a container/);
  });

  it("refuses :: even with container opt-in", async () => {
    await expect(
      startServer(vault, "::", 0, {
        publicPort: 8787,
        containerBindAny: true,
        inContainer: true,
      }),
    ).rejects.toThrow(/::/);
  });

  it("refuses arbitrary non-loopback even with publicPort", async () => {
    await expect(startServer(vault, "192.168.1.10", 0, { publicPort: 8787 })).rejects.toThrow(
      /http-bind/,
    );
  });

  it("allows 0.0.0.0 only with container opt-in and published loopback Host", async () => {
    server = await startServer(vault, "0.0.0.0", 0, {
      publicPort: 18787,
      containerBindAny: true,
      inContainer: true,
    });
    const { port } = server;
    expect(server.baseUrl).toBe("http://127.0.0.1:18787");
    const bodyFor = (hostHeader: string) =>
      new Promise<string>((resolve, reject) => {
        request(
          {
            host: "127.0.0.1",
            port,
            path: "/ingest",
            method: "POST",
            headers: { host: hostHeader, "content-type": "application/json" },
          },
          (res) => {
            res.setEncoding("utf8");
            let d = "";
            res.on("data", (c) => {
              d += c;
            });
            res.on("end", () => resolve(d));
          },
        )
          .on("error", reject)
          .end("{}");
      });
    expect(await bodyFor(`127.0.0.1:${port}`)).toBe('{"error":{"code":"FORBIDDEN"}}');
    expect(await bodyFor("evil.example:18787")).toBe('{"error":{"code":"FORBIDDEN"}}');
    // Correct published Host: Host accepted → auth denial (still FORBIDDEN envelope for empty body)
    const okHost = await new Promise<number>((resolve, reject) => {
      request(
        {
          host: "127.0.0.1",
          port,
          path: "/ingest",
          method: "POST",
          headers: { host: "127.0.0.1:18787", "content-type": "application/json" },
        },
        (res) => resolve(res.statusCode ?? 0),
      )
        .on("error", reject)
        .end("{}");
    });
    expect(okHost).toBe(403);
  });

  it("checks Host, Origin and body size", async () => {
    server = await startServer(vault, "127.0.0.1", 0);
    const { port, baseUrl } = server;
    const bodyFor = (headers: Record<string, string>) =>
      new Promise((resolve, reject) => {
        request({ host: "127.0.0.1", port, path: "/ingest", method: "POST", headers }, (res) => {
          res.setEncoding("utf8").once("data", resolve);
        })
          .on("error", reject)
          .end("{}");
      });
    expect(await bodyFor({ host: "evil.test" })).toBe('{"error":{"code":"FORBIDDEN"}}');
    const evil = await fetch(`${baseUrl}/ingest`, {
      method: "POST",
      headers: { origin: "http://evil.test" },
    });
    expect(await evil.json()).toEqual({ error: { code: "FORBIDDEN" } });
    const big = await fetch(`${baseUrl}/ingest`, {
      method: "POST",
      body: "x".repeat(MAX_BODY_BYTES + 1),
    });
    expect(big.status).toBe(413);
  });

  it("returns data only after audit, and an opaque denial on any failure", async () => {
    await seed();
    const { token } = vault.tokens.mintMcp(policy);
    expect((await call(token)).result).toBeDefined();
    const denied = { jsonrpc: "2.0", id: 7, error: DENIED };
    expect(await mcp(token, "no/such", {})).toEqual(denied);
    expect(await mcp(token, "tools/call", { name: 3 })).toEqual(denied);

    vault.audit.append = async () => {
      throw new Error("disk full");
    };
    expect(await call(token)).toEqual(denied);
    vault.tokens.verifyMcpToken = async () => {
      throw new Error("internal detail");
    };
    expect(await mcp(token, "tools/list", {})).toEqual(denied);
  });
});
