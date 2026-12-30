/** Helpers for the Apple Health import harness scenario. */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { runTonacle, type CliResult } from "./cli.js";
import type { VaultSession } from "./session.js";

export type AppleHealthReport = {
  read: number;
  imported: number;
  duplicates: number;
  ignored_by_type: Record<string, number>;
  rejected_by_reason: Record<string, number>;
  excluded_frozen: number;
};

/**
 * Synthetic export with a real iOS-style internal HealthData DTD (ELEMENT/ATTLIST only).
 * Five HR points in 2024-W45 plus one steps sample and one unknown type.
 */
export function syntheticAppleHealthExport(): string {
  const hrs = [60, 70, 80, 90, 100];
  const records = hrs.map(
    (v, i) =>
      `<Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Watch" unit="count/min" startDate="2024-11-04 09:0${i}:00 +0100" endDate="2024-11-04 09:0${i}:00 +0100" value="${v}"/>`,
  );
  records.push(
    `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0100" endDate="2024-11-04 10:00:00 +0100" value="1000"/>`,
  );
  records.push(
    `<Record type="HKQuantityTypeIdentifierFlightsClimbed" sourceName="Watch" unit="count" startDate="2024-11-04 11:00:00 +0100" endDate="2024-11-04 11:00:00 +0100" value="3"/>`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE HealthData [
<!ELEMENT HealthData (ExportDate, Me, Record*)>
<!ATTLIST HealthData locale CDATA #REQUIRED>
<!ELEMENT ExportDate EMPTY>
<!ATTLIST ExportDate value CDATA #REQUIRED>
<!ELEMENT Me EMPTY>
<!ELEMENT Record EMPTY>
<!ATTLIST Record type CDATA #REQUIRED unit CDATA #IMPLIED value CDATA #IMPLIED sourceName CDATA #IMPLIED startDate CDATA #REQUIRED endDate CDATA #IMPLIED>
]>
<HealthData locale="en_US">
  <ExportDate value="2024-12-01 12:00:00 +0000"/>
  ${records.join("\n  ")}
</HealthData>
`;
}

export function writeSyntheticAppleHealth(session: VaultSession): string {
  const file = path.join(session.ws.root, "export.xml");
  writeFileSync(file, syntheticAppleHealthExport(), { mode: 0o600 });
  return file;
}

export function importAppleHealthExport(
  session: VaultSession,
  file: string,
  source = "apple-health",
): Promise<CliResult> {
  return runTonacle([
    "admin",
    "import-apple-health",
    "--data-dir",
    session.ws.dataDir,
    "--master-key-file",
    session.ws.masterKeyFile,
    "--source",
    source,
    file,
  ]);
}

export function assertAppleHealthReport(res: CliResult, expected: AppleHealthReport): void {
  if (res.code !== 0) {
    throw new Error(`import-apple-health failed (${res.code}): ${res.stderr}`);
  }
  const actual: unknown = JSON.parse(res.stdout);
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(
      `apple-health report mismatch: got ${res.stdout} expected ${JSON.stringify(expected)}`,
    );
  }
}
