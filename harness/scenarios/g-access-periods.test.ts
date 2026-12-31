import {
  HEALTH_TOOL,
  assertCallOk,
  assertAtLeast,
  assertEqual,
  assertExactWeekSeries,
  assertImportCounts,
  assertNotEqual,
  callToolCaptured,
  countDecisions,
  countServerStderrOccurrences,
  csvLines,
  describe,
  expectAuditChainValid,
  expectOpaqueDenial,
  faketimeEnv,
  importHealthCsv,
  mintHealthAggregateToken,
  mintWeekToken,
  mintMcpToken,
  restartVaultServer,
  revokeToken,
  rotateToken,
  runTonacle,
  scenarioTest,
  soonMcpExpiresAt,
  waitForServerStderr,
  withMcpSession,
  withVaultSession,
  writePolicyFile,
} from "../lib/scenario.js";

const ARGS = { metric: "heart_rate" };

// Closed weeks: 2024-W45 / W46 / W47 (Mondays 11-04, 11-11, 11-18).
const W45 = csvLines("2024-11-04T08:00:00Z", [60, 70, 80, 90, 100]);
const W46 = csvLines("2024-11-11T08:00:00Z", [100, 100, 110, 120, 120]);
const W47 = csvLines("2024-11-18T08:00:00Z", [50, 50, 50, 50, 50]);
const W48 = csvLines("2024-11-25T08:00:00Z", [70, 70, 70, 70, 70]);

describe("Scenario G — MCP token access periods", () => {
  scenarioTest("G1 not_after that is not a Monday is refused at mint", async () => {
    await withVaultSession(async (session) => {
      const midWeek = writePolicyFile(
        session.ws.root,
        {
          domains: ["health"],
          kinds: ["metric"],
          allowed_fields: ["value"],
          mode: "aggregate_only",
          min_bucket_size: 5,
          max_sensitivity: "secret",
          granularity: "week",
          expires_at: soonMcpExpiresAt(),
          allowed_metrics: ["heart_rate"],
          not_before: "2024-11-04T00:00:00Z",
          // Wednesday — would peel mid-week under a week token.
          not_after: "2024-11-06T00:00:00Z",
        },
        "mid-week-not-after.json",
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
          midWeek,
          "--json",
        ],
        { timeoutMs: 10_000 },
      );
      assertNotEqual(minted.code, 0, "mid-week not_after must be refused at mint");
      assertEqual(
        (minted.stderr + minted.stdout).includes("invalid MCP policy"),
        true,
        "mint error names invalid MCP policy",
      );
      assertEqual(
        (minted.stderr + minted.stdout).includes("2024-11-11T00:00:00.000Z"),
        true,
        "mint error proposes the next Monday ISO for not_after",
      );
    });
  });

  scenarioTest("G2 sliding_weeks with granularity all is refused at mint", async () => {
    await withVaultSession(async (session) => {
      const slidingAll = writePolicyFile(
        session.ws.root,
        {
          domains: ["health"],
          kinds: ["metric"],
          allowed_fields: ["value"],
          mode: "aggregate_only",
          min_bucket_size: 5,
          max_sensitivity: "secret",
          granularity: "all",
          expires_at: soonMcpExpiresAt(),
          allowed_metrics: ["heart_rate"],
          not_before: "2024-11-04T00:00:00Z",
          window: { kind: "sliding_weeks", weeks: 4 },
        },
        "sliding-on-all.json",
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
          slidingAll,
          "--json",
        ],
        { timeoutMs: 10_000 },
      );
      assertNotEqual(minted.code, 0, "sliding_weeks on all must be refused at mint");
      assertEqual(
        (minted.stderr + minted.stdout).includes("invalid MCP policy"),
        true,
        "mint error names invalid MCP policy",
      );
    });
  });

  scenarioTest(
    "G3 overlapping not_after bounds do not isolate less than a week",
    async () => {
      await withVaultSession(async (session) => {
        assertImportCounts(await importHealthCsv(session, [...W45, ...W46, ...W47]), 15, 0);

        // End exclusive after W45 vs after W46 — difference is exactly one closed week.
        const early = await mintWeekToken(session, {
          not_before: "2024-11-04T00:00:00Z",
          not_after: "2024-11-11T00:00:00Z",
        });
        const late = await mintWeekToken(session, {
          not_before: "2024-11-04T00:00:00Z",
          not_after: "2024-11-18T00:00:00Z",
        });

        await withMcpSession(session, early.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
          assertCallOk(call);
          assertExactWeekSeries(call.result, [{ count: 5, avg: 80, bucket: "2024-W45" }]);
        });
        await withMcpSession(session, late.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
          assertCallOk(call);
          assertExactWeekSeries(call.result, [
            { count: 5, avg: 80, bucket: "2024-W45" },
            { count: 5, avg: 110, bucket: "2024-W46" },
          ]);
        });
      });
    },
  );

  scenarioTest(
    "G4 sliding week window: two reads a week apart stay week-granular",
    async () => {
      // Product never reads a test clock: freeze Date via libfaketime LD_PRELOAD.
      await withVaultSession(async (session) => {
        assertImportCounts(
          await importHealthCsv(session, [...W45, ...W46, ...W47, ...W48]),
          20,
          0,
        );

        const sliding = await mintWeekToken(session, {
          not_before: "2024-11-04T00:00:00Z",
          window: { kind: "sliding_weeks", weeks: 2 },
        });

        await restartVaultServer(session, faketimeEnv("2024-11-25T12:00:00.000Z"));

        await withMcpSession(session, sliding.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
          assertCallOk(call);
          assertExactWeekSeries(call.result, [
            { count: 5, avg: 110, bucket: "2024-W46" },
            { count: 5, avg: 50, bucket: "2024-W47" },
          ]);
        });

        await restartVaultServer(session, faketimeEnv("2024-12-02T12:00:00.000Z"));

        await withMcpSession(session, sliding.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
          assertCallOk(call);
          assertExactWeekSeries(call.result, [
            { count: 5, avg: 50, bucket: "2024-W47" },
            { count: 5, avg: 70, bucket: "2024-W48" },
          ]);
        });
      });
    },
  );

  scenarioTest("G5 rotate-token is atomic and audited once", async () => {
    await withVaultSession(async (session) => {
      assertImportCounts(await importHealthCsv(session, W45), 5, 0);
      // Reuse one expires_at string so an equal rotate is not an expires widen.
      const expires = soonMcpExpiresAt();
      const original = await mintHealthAggregateToken(session, {
        not_before: "2024-11-04T00:00:00Z",
        expires_at: expires,
      });

      const nextPolicy = writePolicyFile(
        session.ws.root,
        {
          domains: ["health"],
          kinds: ["metric"],
          allowed_fields: ["value"],
          mode: "aggregate_only",
          min_bucket_size: 5,
          max_sensitivity: "top_secret",
          granularity: "all",
          expires_at: expires,
          allowed_metrics: ["heart_rate"],
          not_before: "2024-11-04T00:00:00Z",
        },
        "rotate-next.json",
      );
      const rotated = await rotateToken({
        dataDir: session.ws.dataDir,
        masterKeyFile: session.ws.masterKeyFile,
        tokenId: original.token_id,
        policyFile: nextPolicy,
      });
      session.tokens.push(rotated.token);

      await withMcpSession(session, original.token, async (mcp) => {
        expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
      });
      await withMcpSession(session, rotated.token, async (mcp) => {
        const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(call);
      });

      const audit = await expectAuditChainValid({
        dataDir: session.ws.dataDir,
        masterKeyFile: session.ws.masterKeyFile,
      });
      const expectedId =
        "admin:rotate-token:" +
        JSON.stringify({ from: original.token_id, to: rotated.token_id });
      const matches = audit.entries.filter((e) => e.token_id === expectedId);
      assertEqual(matches.length, 1, "exactly one rotate audit entry linking both ids");
      assertEqual(matches[0]?.decision, "allow", "rotate audit is allow");

      // Failed rotate (bad policy) must leave the live token intact.
      const badPolicy = writePolicyFile(
        session.ws.root,
        {
          domains: ["health"],
          kinds: ["metric"],
          allowed_fields: ["value"],
          mode: "aggregate_only",
          min_bucket_size: 5,
          max_sensitivity: "secret",
          granularity: "all",
          expires_at: expires,
          allowed_metrics: ["heart_rate"],
          not_before: "2024-11-04T00:00:00Z",
          not_after: "2024-11-06T00:00:00Z",
        },
        "rotate-bad.json",
      );
      const failed = await runTonacle(
        [
          "admin",
          "rotate-token",
          "--data-dir",
          session.ws.dataDir,
          "--master-key-file",
          session.ws.masterKeyFile,
          "--token-id",
          rotated.token_id,
          "--policy-file",
          badPolicy,
          "--json",
        ],
        { timeoutMs: 10_000 },
      );
      assertNotEqual(failed.code, 0, "rotate with mid-week not_after must fail");
      await withMcpSession(session, rotated.token, async (mcp) => {
        const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
        assertCallOk(call);
      });

      await revokeToken({
        dataDir: session.ws.dataDir,
        masterKeyFile: session.ws.masterKeyFile,
        tokenId: rotated.token_id,
      });
      const revokedRotate = await runTonacle(
        [
          "admin",
          "rotate-token",
          "--data-dir",
          session.ws.dataDir,
          "--master-key-file",
          session.ws.masterKeyFile,
          "--token-id",
          rotated.token_id,
          "--policy-file",
          nextPolicy,
          "--json",
        ],
        { timeoutMs: 10_000 },
      );
      assertNotEqual(revokedRotate.code, 0, "rotate of revoked token must fail");
    });
  });

  scenarioTest(
    "G6 expired token read is opaque PERMISSION_DENIED and audited",
    async () => {
      await withVaultSession(async (session) => {
        assertImportCounts(await importHealthCsv(session, W45), 5, 0);
        const expired = await mintHealthAggregateToken(session, {
          not_before: "2024-11-04T00:00:00Z",
          // Fixed past instant — scenarios cannot use the Date global.
          expires_at: "2000-01-01T00:00:00.000Z",
        });
        const before = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        const denies = countDecisions(before.entries, "deny");
        const expiryLine =
          "jeton " +
          expired.token_id +
          " expiré le 2000-01-01T00:00:00.000Z ; relancer avec `rotate-token`";
        await withMcpSession(session, expired.token, async (mcp) => {
          expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
        });
        await waitForServerStderr(session, expiryLine);
        const mid = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        assertEqual(countDecisions(mid.entries, "deny"), denies + 1, "expired read audited deny");
        await withMcpSession(session, expired.token, async (mcp) => {
          expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
        });
        assertEqual(
          countServerStderrOccurrences(session, expiryLine),
          1,
          "expiry stderr is written once per token per process",
        );
        const after = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        assertAtLeast(
          countDecisions(after.entries, "deny"),
          denies + 2,
          "second expired read is audited deny",
        );
      });
    },
  );

  scenarioTest(
    "G7 rotate-token refuses a wider policy unless --allow-widen",
    async () => {
      await withVaultSession(async (session) => {
        assertImportCounts(await importHealthCsv(session, W45), 5, 0);
        const expires = soonMcpExpiresAt();
        const original = await mintWeekToken(session, {
          not_before: "2024-11-04T00:00:00Z",
          max_sensitivity: "secret",
          expires_at: expires,
        });
        const wider = writePolicyFile(
          session.ws.root,
          {
            domains: ["health"],
            kinds: ["metric"],
            allowed_fields: ["value"],
            mode: "aggregate_only",
            min_bucket_size: 5,
            max_sensitivity: "top_secret",
            granularity: "week",
            expires_at: expires,
            allowed_metrics: ["heart_rate"],
            not_before: "2024-11-04T00:00:00Z",
          },
          "rotate-widen.json",
        );
        const refused = await runTonacle(
          [
            "admin",
            "rotate-token",
            "--data-dir",
            session.ws.dataDir,
            "--master-key-file",
            session.ws.masterKeyFile,
            "--token-id",
            original.token_id,
            "--policy-file",
            wider,
            "--json",
          ],
          { timeoutMs: 10_000 },
        );
        assertNotEqual(
          refused.code,
          0,
          "rotate-token widen without --allow-widen must be refused",
        );
        assertEqual(
          (refused.stderr + refused.stdout).includes("refuses to widen"),
          true,
          "rotate-token widen without --allow-widen must be refused",
        );
        await withMcpSession(session, original.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
          assertCallOk(call);
        });

        const allowed = await rotateToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          tokenId: original.token_id,
          policyFile: wider,
          allowWiden: true,
        });
        session.tokens.push(allowed.token);
        assertEqual(
          allowed.raw.stderr.includes("rotate-token widen:"),
          true,
          "allow-widen prints the structured diff before the token",
        );
        assertEqual(
          allowed.raw.stderr.includes('"sensitivity":{"from":"secret","to":"top_secret"}'),
          true,
          "allow-widen prints the structured diff before the token",
        );
        assertEqual(
          allowed.raw.stderr.includes(allowed.token),
          false,
          "widen diff never prints the new token secret",
        );
        await withMcpSession(session, original.token, async (mcp) => {
          expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
        });
        await withMcpSession(session, allowed.token, async (mcp) => {
          const call = await callToolCaptured(mcp, HEALTH_TOOL, ARGS);
          assertCallOk(call);
        });

        const audit = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        assertEqual(
          audit.entries.some(
            (e) =>
              e.decision === "allow" &&
              e.token_id.includes('"allow_widen":true') &&
              e.token_id.includes(original.token_id) &&
              e.token_id.includes(allowed.token_id) &&
              e.token_id.includes('"widen"') &&
              e.token_id.includes('"sensitivity"'),
          ),
          true,
          "widen rotate audit records allow_widen and the widen diff",
        );

        // Equal rotate with --allow-widen must not audit allow_widen (D1).
        const same = writePolicyFile(
          session.ws.root,
          {
            domains: ["health"],
            kinds: ["metric"],
            allowed_fields: ["value"],
            mode: "aggregate_only",
            min_bucket_size: 5,
            max_sensitivity: "top_secret",
            granularity: "week",
            expires_at: expires,
            allowed_metrics: ["heart_rate"],
            not_before: "2024-11-04T00:00:00Z",
          },
          "rotate-same.json",
        );
        const equal = await rotateToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          tokenId: allowed.token_id,
          policyFile: same,
          allowWiden: true,
        });
        session.tokens.push(equal.token);
        const afterEqual = await expectAuditChainValid({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
        });
        const equalId =
          "admin:rotate-token:" +
          JSON.stringify({ from: allowed.token_id, to: equal.token_id });
        assertEqual(
          afterEqual.entries.filter((e) => e.token_id === equalId).length,
          1,
          "non-widening allow-widen audits without allow_widen",
        );
        assertEqual(
          afterEqual.entries.some(
            (e) =>
              e.token_id.includes(allowed.token_id) &&
              e.token_id.includes(equal.token_id) &&
              e.token_id.includes("allow_widen"),
          ),
          false,
          "non-widening rotate must not audit allow_widen",
        );

        // R1: lowered min_bucket_size is a widen (keep expires equal so only the
        // bucket floor differs — otherwise expires-cap refuses first).
        const bucketExpires = soonMcpExpiresAt();
        const coarse = await mintWeekToken(session, {
          not_before: "2024-11-04T00:00:00Z",
          max_sensitivity: "secret",
          min_bucket_size: 10,
          expires_at: bucketExpires,
        });
        const lowerBucket = writePolicyFile(
          session.ws.root,
          {
            domains: ["health"],
            kinds: ["metric"],
            allowed_fields: ["value"],
            mode: "aggregate_only",
            min_bucket_size: 5,
            max_sensitivity: "secret",
            granularity: "week",
            expires_at: bucketExpires,
            allowed_metrics: ["heart_rate"],
            not_before: "2024-11-04T00:00:00Z",
          },
          "rotate-lower-bucket.json",
        );
        const bucketRefused = await runTonacle(
          [
            "admin",
            "rotate-token",
            "--data-dir",
            session.ws.dataDir,
            "--master-key-file",
            session.ws.masterKeyFile,
            "--token-id",
            coarse.token_id,
            "--policy-file",
            lowerBucket,
            "--json",
          ],
          { timeoutMs: 10_000 },
        );
        assertNotEqual(
          bucketRefused.code,
          0,
          "lowered min_bucket_size without --allow-widen must be refused",
        );
      });
    },
  );

  scenarioTest(
    "G8 product serve ignores TONACLE_TEST_NOW for expiry",
    async () => {
      await withVaultSession(async (session) => {
        assertImportCounts(await importHealthCsv(session, W45), 5, 0);
        // Expires June 2026; real clock is after that. A May test clock would
        // wrongly keep the token live — product must still deny.
        const expired = await mintHealthAggregateToken(session, {
          not_before: "2024-11-04T00:00:00Z",
          expires_at: "2026-06-01T00:00:00.000Z",
        });
        await restartVaultServer(session, {
          TONACLE_TEST_NOW: "2026-05-01T00:00:00.000Z",
        });
        await withMcpSession(session, expired.token, async (mcp) => {
          expectOpaqueDenial(await callToolCaptured(mcp, HEALTH_TOOL, ARGS));
        });
      });
    },
  );

  scenarioTest(
    "G9 rotate-token renews expired tokens within origin duration",
    async () => {
      await withVaultSession(async (session) => {
        assertImportCounts(await importHealthCsv(session, W45), 5, 0);

        const basePolicy = {
          domains: ["health"],
          kinds: ["metric"],
          allowed_fields: ["value"],
          mode: "aggregate_only",
          min_bucket_size: 5,
          max_sensitivity: "top_secret",
          granularity: "all",
          allowed_metrics: ["heart_rate"],
          not_before: "2024-11-04T00:00:00Z",
        };

        // Mint under faketime: issued_at is the server clock, never not_before.
        // Origin duration ≈ 55min (leave headroom so @-start faketime startup
        // latency cannot push an equal-looking successor over the cap).
        const hourPolicy = writePolicyFile(
          session.ws.root,
          { ...basePolicy, expires_at: "2024-01-01T00:55:00.000Z" },
          "past-hour.json",
        );
        const hour = await mintMcpToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          policyFile: hourPolicy,
          env: faketimeEnv("2024-01-01T00:00:00.000Z"),
        });
        session.tokens.push(hour.token);

        const renewAt = faketimeEnv("2024-06-15T12:00:00.000Z");
        const overHour = writePolicyFile(
          session.ws.root,
          { ...basePolicy, expires_at: "2024-06-15T13:05:00.000Z" },
          "renew-over-hour.json",
        );
        const overHourRefused = await runTonacle(
          [
            "admin",
            "rotate-token",
            "--data-dir",
            session.ws.dataDir,
            "--master-key-file",
            session.ws.masterKeyFile,
            "--token-id",
            hour.token_id,
            "--policy-file",
            overHour,
            "--json",
          ],
          { timeoutMs: 10_000, env: renewAt },
        );
        assertNotEqual(
          overHourRefused.code,
          0,
          "rotate-token expiry beyond origin duration must be refused",
        );
        assertEqual(
          (overHourRefused.stderr + overHourRefused.stdout).includes("refuses to widen"),
          true,
          "rotate-token expiry beyond origin duration must be refused",
        );

        const underHour = writePolicyFile(
          session.ws.root,
          { ...basePolicy, expires_at: "2024-06-15T12:50:00.000Z" },
          "renew-under-hour.json",
        );
        const renewedHour = await rotateToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          tokenId: hour.token_id,
          policyFile: underHour,
          env: renewAt,
        });
        session.tokens.push(renewedHour.token);

        // Ancient not_before must not be treated as issued_at (duration stays ~55min).
        const ancientPolicy = writePolicyFile(
          session.ws.root,
          {
            ...basePolicy,
            not_before: "1969-12-29T00:00:00.000Z",
            expires_at: "2024-01-01T00:55:00.000Z",
          },
          "ancient-nb-hour.json",
        );
        const ancient = await mintMcpToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          policyFile: ancientPolicy,
          env: faketimeEnv("2024-01-01T00:00:00.000Z"),
        });
        session.tokens.push(ancient.token);
        const ancientFar = writePolicyFile(
          session.ws.root,
          {
            ...basePolicy,
            not_before: "1969-12-29T00:00:00.000Z",
            expires_at: "2025-06-15T12:00:00.000Z",
          },
          "ancient-nb-far.json",
        );
        const ancientRefused = await runTonacle(
          [
            "admin",
            "rotate-token",
            "--data-dir",
            session.ws.dataDir,
            "--master-key-file",
            session.ws.masterKeyFile,
            "--token-id",
            ancient.token_id,
            "--policy-file",
            ancientFar,
            "--json",
          ],
          { timeoutMs: 10_000, env: renewAt },
        );
        assertNotEqual(
          ancientRefused.code,
          0,
          "ancient not_before must not extend expiry renewal",
        );

        // Injected policy issued_at is an unknown field (.strict()).
        const injected = writePolicyFile(
          session.ws.root,
          {
            ...basePolicy,
            expires_at: "2024-06-15T12:55:00.000Z",
            issued_at: "1990-01-01T00:00:00.000Z",
          },
          "renew-injected.json",
        );
        const badField = await runTonacle(
          [
            "admin",
            "rotate-token",
            "--data-dir",
            session.ws.dataDir,
            "--master-key-file",
            session.ws.masterKeyFile,
            "--token-id",
            renewedHour.token_id,
            "--policy-file",
            injected,
            "--json",
          ],
          { timeoutMs: 10_000, env: renewAt },
        );
        assertNotEqual(badField.code, 0, "policy issued_at field must be refused");

        // 30d origin: over refused, under OK.
        const monthPolicy = writePolicyFile(
          session.ws.root,
          { ...basePolicy, expires_at: "2024-01-31T00:00:00.000Z" },
          "past-month.json",
        );
        const month = await mintMcpToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          policyFile: monthPolicy,
          env: faketimeEnv("2024-01-01T00:00:00.000Z"),
        });
        session.tokens.push(month.token);
        const monthRenewAt = faketimeEnv("2024-08-01T00:00:00.000Z");
        const monthOver = writePolicyFile(
          session.ws.root,
          { ...basePolicy, expires_at: "2024-09-01T00:00:01.000Z" },
          "renew-over-month.json",
        );
        const monthOverRefused = await runTonacle(
          [
            "admin",
            "rotate-token",
            "--data-dir",
            session.ws.dataDir,
            "--master-key-file",
            session.ws.masterKeyFile,
            "--token-id",
            month.token_id,
            "--policy-file",
            monthOver,
            "--json",
          ],
          { timeoutMs: 10_000, env: monthRenewAt },
        );
        assertNotEqual(
          monthOverRefused.code,
          0,
          "rotate-token 30d expiry beyond origin duration must be refused",
        );
        const monthUnder = writePolicyFile(
          session.ws.root,
          { ...basePolicy, expires_at: "2024-08-30T00:00:00.000Z" },
          "renew-under-month.json",
        );
        const renewedMonth = await rotateToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          tokenId: month.token_id,
          policyFile: monthUnder,
          env: monthRenewAt,
        });
        session.tokens.push(renewedMonth.token);

        // Three rotations at ~55min each: successor issued_at is fresh, so a
        // later attempt to jump to 2h is always a widen (duration cannot grow).
        const chain0Policy = writePolicyFile(
          session.ws.root,
          { ...basePolicy, expires_at: "2024-01-01T00:55:00.000Z" },
          "chain-0.json",
        );
        let chain = await mintMcpToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          policyFile: chain0Policy,
          env: faketimeEnv("2024-01-01T00:00:00.000Z"),
        });
        session.tokens.push(chain.token);
        const chain1 = writePolicyFile(
          session.ws.root,
          { ...basePolicy, expires_at: "2024-02-01T00:50:00.000Z" },
          "chain-1.json",
        );
        chain = await rotateToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          tokenId: chain.token_id,
          policyFile: chain1,
          env: faketimeEnv("2024-02-01T00:00:00.000Z"),
        });
        session.tokens.push(chain.token);
        const chain2 = writePolicyFile(
          session.ws.root,
          { ...basePolicy, expires_at: "2024-03-01T00:45:00.000Z" },
          "chain-2.json",
        );
        chain = await rotateToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          tokenId: chain.token_id,
          policyFile: chain2,
          env: faketimeEnv("2024-03-01T00:00:00.000Z"),
        });
        session.tokens.push(chain.token);
        const chain3 = writePolicyFile(
          session.ws.root,
          { ...basePolicy, expires_at: "2024-04-01T00:40:00.000Z" },
          "chain-3.json",
        );
        chain = await rotateToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          tokenId: chain.token_id,
          policyFile: chain3,
          env: faketimeEnv("2024-04-01T00:00:00.000Z"),
        });
        session.tokens.push(chain.token);
        const grow = writePolicyFile(
          session.ws.root,
          { ...basePolicy, expires_at: "2024-05-01T02:00:00.000Z" },
          "chain-grow.json",
        );
        const growRefused = await runTonacle(
          [
            "admin",
            "rotate-token",
            "--data-dir",
            session.ws.dataDir,
            "--master-key-file",
            session.ws.masterKeyFile,
            "--token-id",
            chain.token_id,
            "--policy-file",
            grow,
            "--json",
          ],
          { timeoutMs: 10_000, env: faketimeEnv("2024-05-01T00:00:00.000Z") },
        );
        assertNotEqual(
          growRefused.code,
          0,
          "rotate-token chain must not grow origin duration",
        );
        assertEqual(
          (growRefused.stderr + growRefused.stdout).includes("refuses to widen"),
          true,
          "rotate-token chain must not grow origin duration",
        );
      });
    },
  );

  scenarioTest(
    "G10 MCP token expires_at capped at 90 days even with --allow-widen",
    async () => {
      await withVaultSession(async (session) => {
        const basePolicy = {
          domains: ["health"],
          kinds: ["metric"],
          allowed_fields: ["value"],
          mode: "aggregate_only",
          min_bucket_size: 5,
          max_sensitivity: "top_secret",
          granularity: "all",
          allowed_metrics: ["heart_rate"],
          not_before: "2024-11-04T00:00:00Z",
        };
        const mintAt = faketimeEnv("2024-01-01T00:00:00.000Z");
        const under = writePolicyFile(
          session.ws.root,
          {
            ...basePolicy,
            expires_at: "2024-03-30T23:59:59.000Z",
          },
          "ttl-under.json",
        );
        const underMint = await mintMcpToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          policyFile: under,
          env: mintAt,
        });
        session.tokens.push(underMint.token);

        const exact = writePolicyFile(
          session.ws.root,
          {
            ...basePolicy,
            expires_at: "2024-03-31T00:00:00.000Z",
          },
          "ttl-exact.json",
        );
        const exactMint = await mintMcpToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          policyFile: exact,
          env: mintAt,
        });
        session.tokens.push(exactMint.token);

        const over = writePolicyFile(
          session.ws.root,
          {
            ...basePolicy,
            expires_at: "2024-03-31T00:00:01.000Z",
          },
          "ttl-over.json",
        );
        const overMint = await runTonacle(
          [
            "admin",
            "mint-mcp-token",
            "--data-dir",
            session.ws.dataDir,
            "--master-key-file",
            session.ws.masterKeyFile,
            "--policy-file",
            over,
            "--json",
          ],
          { timeoutMs: 10_000, env: mintAt },
        );
        assertNotEqual(
          overMint.code,
          0,
          "MCP token expires_at exceeds 90 days must be refused",
        );
        assertEqual(
          (overMint.stderr + overMint.stdout).includes("exceeds 90 days"),
          true,
          "MCP token expires_at exceeds 90 days must be refused",
        );

        // Rotation beyond 90 days refused even with --allow-widen.
        const short = writePolicyFile(
          session.ws.root,
          { ...basePolicy, expires_at: "2024-01-01T01:00:00.000Z" },
          "ttl-short.json",
        );
        const shortMint = await mintMcpToken({
          dataDir: session.ws.dataDir,
          masterKeyFile: session.ws.masterKeyFile,
          policyFile: short,
          env: mintAt,
        });
        session.tokens.push(shortMint.token);
        const widenOver = writePolicyFile(
          session.ws.root,
          {
            ...basePolicy,
            expires_at: "2024-03-31T00:00:01.000Z",
          },
          "ttl-widen-over.json",
        );
        const widenRefused = await runTonacle(
          [
            "admin",
            "rotate-token",
            "--data-dir",
            session.ws.dataDir,
            "--master-key-file",
            session.ws.masterKeyFile,
            "--token-id",
            shortMint.token_id,
            "--policy-file",
            widenOver,
            "--allow-widen",
            "--json",
          ],
          { timeoutMs: 10_000, env: mintAt },
        );
        assertNotEqual(
          widenRefused.code,
          0,
          "MCP token expires_at exceeds 90 days must be refused",
        );
        assertEqual(
          (widenRefused.stderr + widenRefused.stdout).includes("exceeds 90 days"),
          true,
          "allow-widen cannot bypass the 90-day expires_at ceiling",
        );
      });
    },
  );
});
