import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APPLE_HEALTH_MAP } from "../../src/vault/apple-health-mapping.js";
import { parseAppleHealthDate } from "../../src/vault/apple-health-dates.js";
import {
  AppleHealthImportError,
  parseAppleHealthExport,
} from "../../src/vault/apple-health-parse.js";
import { openVault, type Vault } from "../../src/vault/vault.js";

let dir: string;
let vault: Vault;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "tonacle-ah-"));
  vault = openVault(path.join(dir, "vault"), Buffer.from("unit-test-master-apple"));
});
afterEach(() => {
  vault.close();
  rmSync(dir, { recursive: true, force: true });
});

function writeXml(body: string): string {
  const file = path.join(dir, "export.xml");
  writeFileSync(file, `<?xml version="1.0"?>\n<HealthData>\n${body}\n</HealthData>\n`);
  return file;
}

describe("Apple Health dates and units", () => {
  it("normalizes startDate with offset to UTC", () => {
    expect(parseAppleHealthDate("2024-11-04 09:00:00 +0100")).toBe("2024-11-04T08:00:00.000Z");
    expect(parseAppleHealthDate("2024-11-04 09:00:00 -0500")).toBe("2024-11-04T14:00:00.000Z");
    expect(parseAppleHealthDate("2024-11-04T09:00:00Z")).toBeUndefined();
    expect(parseAppleHealthDate("not-a-date")).toBeUndefined();
  });

  it("converts body mass units to kg and rejects unknown units", () => {
    const convert = APPLE_HEALTH_MAP.HKQuantityTypeIdentifierBodyMass.convert;
    expect(convert(70, "kg")).toBe(70);
    expect(convert(70000, "g")).toBe(70);
    expect(convert(220.462, "lb")).toBeCloseTo(100, 3);
    expect(convert(70, "stone")).toBeUndefined();
    expect(APPLE_HEALTH_MAP.HKQuantityTypeIdentifierHeartRate.convert(72, "bpm")).toBeUndefined();
    expect(APPLE_HEALTH_MAP.HKQuantityTypeIdentifierHeartRate.convert(72, "count/min")).toBe(72);
  });
});

describe("Apple Health streaming parse", () => {
  it("ignores unknown types and rejects bad values/dates", async () => {
    const file = writeXml(`
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:00:00 +0100" value="72"/>
  <Record type="HKQuantityTypeIdentifierFlightsClimbed" unit="count" startDate="2024-11-04 09:00:00 +0100" value="1"/>
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="bogus" value="72"/>
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:01:00 +0100" value="NaN"/>
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="bpm" startDate="2024-11-04 09:02:00 +0100" value="72"/>
`);
    const report = await parseAppleHealthExport(file);
    expect(report.read).toBe(5);
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]?.metric).toBe("heart_rate");
    expect(report.ignored_by_type).toEqual({
      HKQuantityTypeIdentifierFlightsClimbed: 1,
      HKQuantityTypeIdentifierHeartRate: 1,
    });
    expect(report.rejected_by_reason).toEqual({
      invalid_date: 1,
      non_finite_value: 1,
    });
  });

  it("refuses DTD and external entities (XXE / billion laughs)", async () => {
    const external = path.join(dir, "secret.txt");
    writeFileSync(external, "LEAKED");
    const xxe = `<?xml version="1.0"?>
<!DOCTYPE HealthData [
  <!ENTITY xxe SYSTEM "file://${external}">
]>
<HealthData>
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:00:00 +0100" value="&xxe;"/>
</HealthData>
`;
    const file = path.join(dir, "xxe.xml");
    writeFileSync(file, xxe);
    await expect(parseAppleHealthExport(file)).rejects.toThrow(AppleHealthImportError);
    await expect(parseAppleHealthExport(file)).rejects.toThrow(/DTD and external entities/);
    expect(readFileSync(external, "utf8")).toBe("LEAKED");
  });

  it("refuses entity-expansion bombs without loading the payload", async () => {
    const bomb = `<?xml version="1.0"?>
<!DOCTYPE bomb [
  <!ENTITY a "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">
  <!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">
  <!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">
]>
<HealthData><Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:00:00 +0100" value="&c;"/></HealthData>
`;
    const file = path.join(dir, "bomb.xml");
    writeFileSync(file, bomb);
    await expect(parseAppleHealthExport(file)).rejects.toThrow(/DTD and external entities/);
  });
});

describe("Apple Health vault import", () => {
  it("imports atomically and is idempotent", async () => {
    const file = writeXml(
      [60, 70, 80, 90, 100]
        .map(
          (v, i) =>
            `<Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:0${i}:00 +0100" value="${v}"/>`,
        )
        .join("\n"),
    );
    const first = await vault.importAppleHealth({ source: "watch", file });
    expect(first).toMatchObject({ read: 5, imported: 5, duplicates: 0, excluded_frozen: 0 });
    const second = await vault.importAppleHealth({ source: "watch", file });
    expect(second).toMatchObject({ read: 5, imported: 0, duplicates: 5, excluded_frozen: 0 });
    const stats = vault.store.metricStats(
      vault.store.handle("health"),
      "heart_rate",
      ["secret"],
      "1970-01-01T00:00:00.000Z",
    );
    expect(stats.count).toBe(5);
    expect(stats.avg).toBe(80);
  });
});
