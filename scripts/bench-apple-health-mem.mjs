#!/usr/bin/env node
/**
 * Measure peak RSS + wall time for admin import-apple-health at N ∈ {50k,200k,1M}.
 */
import {
  createWriteStream,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist/src/cli.js");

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
    else stream.once("drain", resolve);
  });
}

async function writeExport(file, n) {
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
  if (buf) await writeChunk(out, buf);
  await writeChunk(out, `  <ExportDate value="2000-01-20 00:00:00 +0000"/>\n</HealthData>\n`);
  out.end();
  await finished(out);
}

function rssKb(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

async function runOne(n) {
  const dir = mkdtempSync(path.join(tmpdir(), `tonacle-bench-${n}-`));
  try {
    const dataDir = path.join(dir, "data");
    mkdirSync(dataDir, { mode: 0o700 });
    const keyFile = path.join(dir, "master.key");
    writeFileSync(keyFile, "bench-master-key-apple-health-mem!!", { mode: 0o600 });
    const exportFile = path.join(dir, "export.xml");
    process.stderr.write(`generating n=${n}…\n`);
    await writeExport(exportFile, n);

    const args = [
      cli,
      "admin",
      "import-apple-health",
      "--data-dir",
      dataDir,
      "--master-key-file",
      keyFile,
      "--source",
      "bench",
      exportFile,
    ];
    process.stderr.write(`importing n=${n}…\n`);
    const t0 = Date.now();
    let peakRssKb = 0;
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    const sampler = setInterval(() => {
      if (child.pid) {
        const kb = rssKb(child.pid);
        if (kb > peakRssKb) peakRssKb = kb;
      }
    }, 200);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    const code = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    clearInterval(sampler);
    const ms = Date.now() - t0;
    if (code !== 0) {
      throw new Error(`import failed n=${n} code=${code}: ${stderr || stdout}`);
    }
    return {
      n,
      ms,
      peakRssMiB: Math.round(peakRssKb / 1024),
      report: JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const sizes = process.argv.slice(2).map(Number).filter(Boolean);
  const targets = sizes.length > 0 ? sizes : [50_000, 200_000, 1_000_000];
  const rows = [];
  for (const n of targets) {
    rows.push(await runOne(n));
  }
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
