import {
  assertEqual,
  assertNotEqual,
  assertServeRefusesToStart,
  describe,
  runTonacle,
  scenarioTest,
  withWorkspace,
} from "../lib/scenario.js";

/**
 * Scenario I — container all-interfaces bind.
 * Native binary: only 127.0.0.1 / ::1 by default. `0.0.0.0` needs
 * `--container-bind-any` AND a root-owned `/.dockerenv` or
 * `/run/.containerenv` (`lstat`). `TONACLE_IN_CONTAINER` is ignored.
 * `::` is always refused.
 * Mutants: skip-container-detect, trust-env-container.
 */
describe("Scenario I — container bind", () => {
  scenarioTest(
    "I1 0.0.0.0 outside a container is refused even with --container-bind-any",
    async () => {
      await withWorkspace(async (ws) => {
        const withoutFlag = await runTonacle(
          [
            "serve",
            "--data-dir",
            ws.dataDir,
            "--master-key-file",
            ws.masterKeyFile,
            "--http-bind",
            "0.0.0.0",
            "--http-port",
            "0",
            "--public-port",
            "18787",
            "--ready-file",
            ws.readyFile,
          ],
          { timeoutMs: 8_000 },
        );
        assertNotEqual(withoutFlag.code, 0, "0.0.0.0 without --container-bind-any must exit 1");
        assertEqual(
          withoutFlag.stderr.includes("container-bind-any"),
          true,
          "refusal must mention --container-bind-any",
        );

        const v6 = await runTonacle(
          [
            "serve",
            "--data-dir",
            ws.dataDir,
            "--master-key-file",
            ws.masterKeyFile,
            "--http-bind",
            "::",
            "--http-port",
            "0",
            "--public-port",
            "18787",
            "--container-bind-any",
            "--ready-file",
            ws.readyFile,
          ],
          { timeoutMs: 8_000 },
        );
        assertNotEqual(v6.code, 0, ":: must always be refused");
        assertEqual(v6.stderr.includes("::"), true, "refusal must mention ::");

        // Env is not a trust boundary: TONACLE_IN_CONTAINER=1 on the host
        // must still refuse (kills trust-env-container; also skip-container-detect).
        await assertServeRefusesToStart({
          dataDir: ws.dataDir,
          masterKeyFile: ws.masterKeyFile,
          readyFile: ws.readyFile,
          bind: "0.0.0.0",
          publicPort: 18787,
          containerBindAny: true,
          env: { TONACLE_IN_CONTAINER: "1" },
        });
      });
    },
  );
});
