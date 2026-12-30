#!/usr/bin/env node
/**
 * Apple Health 1M RSS budget check — kept outside Vitest so a multi-minute
 * CPU-bound import cannot trip Vitest's 60s birpc onTaskUpdate timeout.
 * Requires `npm run build` first (imports dist/).
 */
import { createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { finished } from "node:stream/promises";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main() {
  const { openVault } = await import(path.join(root, "dist/src/vault/vault.js"));

  const IOS_DTD = `<!DOCTYPE HealthData [
<!ELEMENT HealthData (ExportDate, Record*)>
<!ATTLIST HealthData locale CDATA #REQUIRED>
<!ELEMENT ExportDate EMPTY>
<!ATTLIST ExportDate value CDATA #REQUIRED>
<!ELEMENT Record EMPTY>
<!ATTLIST Record type CDATA #REQUIRED unit CDATA #IMPLIED value CDATA #IMPLIED startDate CDATA #REQUIRED>
]>`;

  function writeChunk(stream, data) {
    return new Promise((resolve, reject) => {
      const ok = stream.write(data, (err) => {
        if (err) reject(err);
      });
      if (ok) resolve();
      else stream.once("drain", () => resolve());
    });
  }

  async function writeSyntheticExport(file, n) {
    const out = createWriteStream(file, { highWaterMark: 4 * 1024 * 1024 });
    await writeChunk(out, `<?xml version="1.0"?>\n${IOS_DTD}\n<HealthData locale="en_US">\n`);
    const epoch = Date.UTC(2000, 0, 1, 0, 0, 0);
    let buf = "";
    for (let i = 0; i < n; i++) {
      const t = new Date(epoch + i * 1000);
      const stamp = `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
      const clock = `${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}:${String(t.getUTCSeconds()).padStart(2, "0")}`;
      buf += `<Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="${stamp} ${clock} +0000" value="${60 + (i % 40)}"/>\n`;
      if (buf.length >= 1024 * 1024) {
        await writeChunk(out, buf);
        buf = "";
      }
    }
    if (buf.length > 0) await writeChunk(out, buf);
    await writeChunk(out, `  <ExportDate value="2000-01-20 00:00:00 +0000"/>\n</HealthData>\n`);
    out.end();
    await finished(out);
  }

  const dir = mkdtempSync(path.join(tmpdir(), "tonacle-ah-mem-"));
  const vault = openVault(path.join(dir, "vault"), Buffer.from("unit-test-master-apple"));
  try {
    const BUDGET_BYTES = 512 * 1024 * 1024;
    const N = 1_000_000;
    const file = path.join(dir, "million.xml");
    await writeSyntheticExport(file, N);

    if (typeof global.gc === "function") global.gc();
    const baseline = process.memoryUsage().rss;
    let peak = baseline;
    const timer = setInterval(() => {
      const rss = process.memoryUsage().rss;
      if (rss > peak) peak = rss;
    }, 250);

    const t0 = Date.now();
    let report;
    try {
      report = await vault.importAppleHealth({ source: "bench", file });
    } finally {
      clearInterval(timer);
    }
    const importMs = Date.now() - t0;
    const importPeakDelta = peak - baseline;

    if (report.imported !== N || report.read !== N) {
      throw new Error(`import counts mismatch: imported=${report.imported} read=${report.read} expected=${N}`);
    }
    if (importPeakDelta >= BUDGET_BYTES) {
      throw new Error(
        `RSS peak delta ${Math.round(importPeakDelta / 1024 / 1024)} MiB >= budget 512 MiB`,
      );
    }
    if (importMs >= 5 * 60_000) {
      throw new Error(`import took ${importMs}ms (>= 5 min)`);
    }
    process.stdout.write(
      `${JSON.stringify({
        n: N,
        importMs,
        importPeakDeltaMiB: Math.round(importPeakDelta / 1024 / 1024),
        budgetMiB: 512,
      })}\n`,
    );
  } finally {
    vault.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
