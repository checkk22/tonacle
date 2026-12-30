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
  deduped: number;
  replaced: number;
  partial_day_excluded: number;
};

const IOS_HEADER = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE HealthData [
<!ELEMENT HealthData (ExportDate, Me, Record*)>
<!ATTLIST HealthData locale CDATA #REQUIRED>
<!ELEMENT ExportDate EMPTY>
<!ATTLIST ExportDate value CDATA #REQUIRED>
<!ELEMENT Me EMPTY>
<!ELEMENT Record EMPTY>
<!ATTLIST Record type CDATA #REQUIRED unit CDATA #IMPLIED value CDATA #IMPLIED sourceName CDATA #IMPLIED startDate CDATA #REQUIRED endDate CDATA #IMPLIED>
]>`;

/**
 * Synthetic export with a real iOS-style internal HealthData DTD (ELEMENT/ATTLIST only).
 * Five HR points in 2024-W45 plus one steps sample and one unknown type.
 * ExportDate is after 2024-11-04 so that local day is closed and rolled up.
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
  return `${IOS_HEADER}
<HealthData locale="en_US">
  <ExportDate value="2024-12-01 12:00:00 +0000"/>
  ${records.join("\n  ")}
</HealthData>
`;
}

/**
 * Watch + iPhone overlapping steps (Watch wins → 5000/day), midnight-spanning
 * sleep attributed to the wake local day, ActiveEnergy / VO2Max, and a partial
 * ExportDate day that must not be published. Closed days: 2024-11-04 … 08.
 */
export function syntheticAppleHealthDedupeExport(): string {
  const records: string[] = [];
  const days = ["04", "05", "06", "07", "08"];
  const prev = ["03", "04", "05", "06", "07"];
  days.forEach((d, i) => {
    const p = prev[i];
    records.push(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-${d} 10:00:00 +0100" endDate="2024-11-${d} 10:00:00 +0100" value="2000"/>`,
    );
    records.push(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-${d} 18:00:00 +0100" endDate="2024-11-${d} 18:00:00 +0100" value="3000"/>`,
    );
    records.push(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="iPhone" unit="count" startDate="2024-11-${d} 12:00:00 +0100" endDate="2024-11-${d} 12:00:00 +0100" value="3000"/>`,
    );
    records.push(
      `<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Watch" startDate="2024-11-${p} 23:00:00 +0100" endDate="2024-11-${d} 07:00:00 +0100" value="HKCategoryValueSleepAnalysisAsleep"/>`,
    );
    records.push(
      `<Record type="HKQuantityTypeIdentifierActiveEnergyBurned" sourceName="Watch" unit="kcal" startDate="2024-11-${d} 20:00:00 +0100" endDate="2024-11-${d} 20:00:00 +0100" value="400"/>`,
    );
    records.push(
      `<Record type="HKQuantityTypeIdentifierVO2Max" sourceName="Watch" unit="ml/kg*min" startDate="2024-11-${d} 08:00:00 +0100" endDate="2024-11-${d} 08:00:00 +0100" value="42"/>`,
    );
  });
  records.push(
    `<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Watch" startDate="2024-11-04 21:00:00 +0100" endDate="2024-11-04 22:00:00 +0100" value="HKCategoryValueSleepAnalysisInBed"/>`,
  );
  records.push(
    `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-10 09:00:00 +0100" endDate="2024-11-10 09:00:00 +0100" value="99999"/>`,
  );
  records.push(
    `<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Watch" startDate="2024-11-09 23:00:00 +0100" endDate="2024-11-10 07:00:00 +0100" value="HKCategoryValueSleepAnalysisAsleep"/>`,
  );
  return `${IOS_HEADER}
<HealthData locale="en_US">
  <ExportDate value="2024-11-10 08:00:00 +0100"/>
  ${records.join("\n  ")}
</HealthData>
`;
}

export function writeSyntheticAppleHealth(session: VaultSession): string {
  const file = path.join(session.ws.root, "export.xml");
  writeFileSync(file, syntheticAppleHealthExport(), { mode: 0o600 });
  return file;
}

export function writeSyntheticAppleHealthDedupe(session: VaultSession): string {
  const file = path.join(session.ws.root, "export-dedupe.xml");
  writeFileSync(file, syntheticAppleHealthDedupeExport(), { mode: 0o600 });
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

export function assertAppleHealthImported(res: CliResult): void {
  if (res.code !== 0) {
    throw new Error(`import-apple-health failed (${res.code}): ${res.stderr}`);
  }
}

export function assertAppleHealthReport(res: CliResult, expected: AppleHealthReport): void {
  assertAppleHealthImported(res);
  const actual: unknown = JSON.parse(res.stdout);
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(
      `apple-health report mismatch: got ${res.stdout} expected ${JSON.stringify(expected)}`,
    );
  }
}
