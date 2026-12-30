import {
  createWriteStream,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { finished } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APPLE_HEALTH_MAP } from "../../src/vault/apple-health-mapping.js";
import {
  exportDateIsFuture,
  parseAppleHealthDate,
  parseAppleHealthExportDate,
} from "../../src/vault/apple-health-dates.js";
import {
  isReservedAppleHealthSource,
  normalizeSourceName,
} from "../../src/contracts/apple-health-source.js";
import {
  formatServerClock,
  futureExportDateMessage,
} from "../../src/vault/apple-health-dates.js";
import { classifySource } from "../../src/vault/apple-health-daily.js";
import {
  AppleHealthImportError,
  APPLE_HEALTH_AUDIT_TOKEN_ID,
  BoundedKeyCounter,
  createMarkupGuard,
  isAllowedHealthDataDtd,
  isAllowedZipExportPath,
  MAX_APPLE_HEALTH_RECORDS,
  MAX_COUNTER_KEYS,
  parseAppleHealthExport,
  parseStrictDecimal,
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

const IOS_DTD = `<!DOCTYPE HealthData [
<!ELEMENT HealthData (ExportDate, Record*)>
<!ATTLIST HealthData locale CDATA #REQUIRED>
<!ELEMENT ExportDate EMPTY>
<!ATTLIST ExportDate value CDATA #REQUIRED>
<!ELEMENT Record EMPTY>
<!ATTLIST Record type CDATA #REQUIRED unit CDATA #IMPLIED value CDATA #IMPLIED startDate CDATA #REQUIRED>
]>`;

function writeXml(body: string, withDtd = false, exportDate = "2024-11-06 12:00:00 +0000"): string {
  const file = path.join(dir, "export.xml");
  const dtd = withDtd ? `${IOS_DTD}\n` : "";
  writeFileSync(
    file,
    `<?xml version="1.0"?>\n${dtd}<HealthData locale="en_US">\n  <ExportDate value="${exportDate}"/>\n${body}\n</HealthData>\n`,
  );
  return file;
}

function writeZip(entries: Record<string, string>): string {
  const root = path.join(dir, "zip-src");
  rmSync(root, { recursive: true, force: true });
  for (const [name, content] of Object.entries(entries)) {
    const full = path.join(root, name);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const zipPath = path.join(dir, "export.zip");
  execFileSync("python3", ["-c", `
import zipfile, os
root = ${JSON.stringify(root)}
out = ${JSON.stringify(zipPath)}
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for dirpath, _, files in os.walk(root):
        for f in files:
            full = os.path.join(dirpath, f)
            z.write(full, os.path.relpath(full, root))
`], { cwd: dir });
  return zipPath;
}

describe("Apple Health dates and units", () => {
  it("normalizes startDate with offset to UTC", () => {
    expect(parseAppleHealthDate("2024-11-04 09:00:00 +0100")).toBe("2024-11-04T08:00:00.000Z");
    expect(parseAppleHealthDate("2024-11-04 09:00:00 -0500")).toBe("2024-11-04T14:00:00.000Z");
    expect(parseAppleHealthDate("2024-11-04T09:00:00Z")).toBeUndefined();
    expect(parseAppleHealthDate("not-a-date")).toBeUndefined();
    expect(parseAppleHealthExportDate("2024-11-04 09:00:00 +1400")?.utcOffsetMinutes).toBe(14 * 60);
    expect(parseAppleHealthExportDate("2024-11-04 09:00:00 +1500")).toBeUndefined();
    expect(parseAppleHealthDate("2024-11-04 09:00:00 +1500")).toBe("2024-11-03T18:00:00.000Z");
    expect(exportDateIsFuture("2099-01-01T00:00:00.000Z", new Date("2026-12-30T00:00:00Z"))).toBe(
      true,
    );
  });

  it("normalizes sources with NFKC, trim, lowercase and a closed alphabet", () => {
    expect(normalizeSourceName("Apple-Health")).toBe("apple-health");
    expect(normalizeSourceName("apple-health ")).toBe("apple-health");
    expect(normalizeSourceName("аpple-health")).toBeUndefined();
    expect(normalizeSourceName("apple\u2011health")).toBeUndefined();
    expect(isReservedAppleHealthSource("apple_health")).toBe(true);
    expect(isReservedAppleHealthSource("apple.health")).toBe(true);
    expect(isReservedAppleHealthSource("applehealth")).toBe(true);
    expect(isReservedAppleHealthSource("Apple_Health")).toBe(true);
  });

  it("converts body mass units to kg and rejects unknown units", () => {
    const convert = APPLE_HEALTH_MAP.HKQuantityTypeIdentifierBodyMass.convert;
    expect(convert(70, "kg")).toBe(70);
    expect(convert(70000, "g")).toBe(70);
    expect(convert(220.462, "lb")).toBeCloseTo(100, 3);
    expect(convert(70, "stone")).toBeUndefined();
    expect(APPLE_HEALTH_MAP.HKQuantityTypeIdentifierHeartRate.convert(72, "bpm")).toBeUndefined();
    expect(APPLE_HEALTH_MAP.HKQuantityTypeIdentifierHeartRate.convert(72, "count/min")).toBe(72);
    expect(APPLE_HEALTH_MAP.HKQuantityTypeIdentifierVO2Max.convert(42, "ml/kg*min")).toBe(42);
    expect(APPLE_HEALTH_MAP.HKQuantityTypeIdentifierActiveEnergyBurned.convert(400, "kcal")).toBe(400);
    expect(APPLE_HEALTH_MAP.HKQuantityTypeIdentifierStepCount.kind).toBe("cumulative");
    expect(APPLE_HEALTH_MAP.HKQuantityTypeIdentifierHeartRate.kind).toBe("point");
  });

  it("accepts only strict decimals and rejects hex/exponent/blank", () => {
    expect(parseStrictDecimal("72")).toBe(72);
    expect(parseStrictDecimal("72.5")).toBe(72.5);
    expect(parseStrictDecimal("0")).toBe(0);
    expect(parseStrictDecimal("")).toBeUndefined();
    expect(parseStrictDecimal(" ")).toBeUndefined();
    expect(parseStrictDecimal("0x40")).toBeUndefined();
    expect(parseStrictDecimal("1e308")).toBeUndefined();
    expect(parseStrictDecimal("-50")).toBe(-50);
    expect(parseStrictDecimal("00")).toBeUndefined();
  });
});

describe("Apple Health counters and DTD allowlist", () => {
  it("uses Map counters immune to toString/__proto__ and caps at 256 keys", () => {
    const c = new BoundedKeyCounter();
    c.bump("toString");
    c.bump("__proto__");
    c.bump("toString");
    const first = c.toObject();
    expect(first["toString"]).toBe(2);
    expect(first["__proto__"]).toBe(1);
    expect(Object.getPrototypeOf(first)).toBe(null);
    for (let i = 0; i < MAX_COUNTER_KEYS - 2; i++) c.bump(`k${i}`);
    c.bump("overflow-a");
    c.bump("overflow-b");
    const obj = c.toObject();
    expect(obj["__other__"]).toBe(2);
    expect(Object.keys(obj).length).toBe(MAX_COUNTER_KEYS + 1);
  });

  it("accepts iOS HealthData ELEMENT/ATTLIST DTD and rejects ENTITY/SYSTEM/PUBLIC/%/PI", () => {
    expect(
      isAllowedHealthDataDtd(`HealthData [
<!ELEMENT HealthData (Record*)>
<!ATTLIST HealthData locale CDATA #REQUIRED>
<!-- comment ok -->
]`),
    ).toBe(true);
    expect(
      isAllowedHealthDataDtd(`HealthData [
<!ENTITY xxe SYSTEM "file:///etc/passwd">
]`),
    ).toBe(false);
    expect(isAllowedHealthDataDtd(`HealthData SYSTEM "http://evil">`)).toBe(false);
    expect(
      isAllowedHealthDataDtd(`HealthData [
<!ELEMENT HealthData (Record*)>
<?pi evil?>
]`),
    ).toBe(false);
    expect(
      isAllowedHealthDataDtd(`HealthData [
<!ELEMENT HealthData (Record*)>
<?xml-stylesheet type="text/xsl" href="evil.xsl"?>
]`),
    ).toBe(false);
  });

  it("classifies device model first: watch → other_wearable → phone", () => {
    expect(classifySource("Garmin Connect", "")).toBe("other_wearable");
    expect(classifySource("Oura", "")).toBe("other_wearable");
    expect(classifySource("iPhone", "")).toBe("phone");
    expect(classifySource("Watch", "")).toBe("watch");
    expect(classifySource("Garmin Connect", "HKDevice model:Watch")).toBe("watch");
    expect(classifySource("Watch", "HKDevice model:iPhone")).toBe("phone");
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
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:03:00 +0100" value="-50"/>
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:04:00 +0100" value="0x40"/>
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:05:00 +0100" value=""/>
`);
    const report = await parseAppleHealthExport(file);
    expect(report.read).toBe(8);
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]?.metric).toBe("heart_rate");
    expect(report.ignored_by_type).toEqual({
      HKQuantityTypeIdentifierFlightsClimbed: 1,
      HKQuantityTypeIdentifierHeartRate: 1,
    });
    expect(report.rejected_by_reason).toEqual({
      invalid_date: 1,
      invalid_value: 3,
      negative_value: 1,
    });
  });

  it("accepts a real iOS internal HealthData DTD without entities", async () => {
    const file = writeXml(
      `<Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:00:00 +0100" value="72"/>`,
      true,
    );
    const report = await parseAppleHealthExport(file);
    expect(report.rows).toHaveLength(1);
  });

  it("refuses xml-stylesheet PI inside the DTD subset before sax (R3)", async () => {
    const file = path.join(dir, "stylesheet-pi.xml");
    writeFileSync(
      file,
      `<?xml version="1.0"?>
<!DOCTYPE HealthData [
<!ELEMENT HealthData (ExportDate, Record*)>
<!ATTLIST HealthData locale CDATA #REQUIRED>
<?xml-stylesheet type="text/xsl" href="evil.xsl"?>
]>
<HealthData locale="en_US">
  <ExportDate value="2024-11-06 12:00:00 +0000"/>
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:00:00 +0100" value="72"/>
</HealthData>
`,
    );
    await expect(parseAppleHealthExport(file)).rejects.toThrow(/DTD and external entities/);
    await expect(vault.importAppleHealth({ file })).rejects.toThrow(
      /DTD and external entities/,
    );

    let threats = 0;
    const guard = createMarkupGuard(() => {
      threats += 1;
    });
    guard("<!DOCTYPE HealthData [\n<!ELEMENT HealthData (Record*)>\n<");
    expect(threats).toBe(0);
    guard("?xml-stylesheet href='x'?>\n]>");
    expect(threats).toBe(1);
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

  it("caps retained mapped records, not ignored Record tags", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 3; i++) {
      lines.push(
        `<Record type="HKQuantityTypeIdentifierFlightsClimbed" unit="count" startDate="2024-11-04 09:00:00 +0100" value="1"/>`,
      );
    }
    lines.push(
      `<Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:00:00 +0100" value="72"/>`,
    );
    const file = writeXml(lines.join("\n"));
    const report = await parseAppleHealthExport(file);
    expect(report.read).toBe(4);
    expect(report.retained).toBe(1);
    expect(report.ignored_by_type["HKQuantityTypeIdentifierFlightsClimbed"]).toBe(3);
    expect(MAX_APPLE_HEALTH_RECORDS).toBe(1_000_000);
  });

  it("uses opaque parse failed for sax errors (no line/column leak)", async () => {
    const file = path.join(dir, "bad.xml");
    writeFileSync(file, `<?xml version="1.0"?><HealthData><Record type="`);
    await expect(parseAppleHealthExport(file)).rejects.toThrow(/^parse failed$/);
  });
});

describe("Apple Health zip paths", () => {
  it("allows only export.xml or apple_health_export/export.xml", () => {
    expect(isAllowedZipExportPath("export.xml")).toBe(true);
    expect(isAllowedZipExportPath("apple_health_export/export.xml")).toBe(true);
    expect(isAllowedZipExportPath("decoy/export.xml")).toBe(false);
    expect(isAllowedZipExportPath("apple_health_export/nested/export.xml")).toBe(false);
  });

  it("imports apple_health_export/export.xml and refuses decoy-only or multi-match zips", async () => {
    const body = `<?xml version="1.0"?>
<HealthData>
  <ExportDate value="2024-12-01 12:00:00 +0000"/>
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:00:00 +0100" value="72"/>
</HealthData>
`;
    const ok = writeZip({ "apple_health_export/export.xml": body });
    const report = await parseAppleHealthExport(ok);
    expect(report.rows).toHaveLength(1);
    expect(report.exportAt).toBe("2024-12-01T12:00:00.000Z");

    const decoy = writeZip({ "decoy/export.xml": body });
    await expect(parseAppleHealthExport(decoy)).rejects.toThrow(/zip has no export\.xml/);

    const multi = writeZip({
      "export.xml": body,
      "apple_health_export/export.xml": body.replace("72", "80"),
    });
    await expect(parseAppleHealthExport(multi)).rejects.toThrow(/multiple export\.xml/);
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
      true,
    );
    const first = await vault.importAppleHealth({ file });
    expect(first).toMatchObject({
      read: 5,
      imported: 5,
      duplicates: 0,
      excluded_frozen: 0,
      deduped: 0,
      replaced: 0,
      partial_day_excluded: 0,
    });
    const second = await vault.importAppleHealth({ file });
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

  it("rolls steps to a noon-UTC daily total, prefers Watch, and drops the export day", async () => {
    const file = writeXml(`
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0100" value="2000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 18:00:00 +0100" value="3000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="iPhone" unit="count" startDate="2024-11-04 12:00:00 +0100" value="3000"/>
  <Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Watch" startDate="2024-11-03 23:00:00 +0100" endDate="2024-11-04 07:00:00 +0100" value="HKCategoryValueSleepAnalysisAsleep"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-06 09:00:00 +0100" value="99999"/>
`);
    const report = await vault.importAppleHealth({ file });
    expect(report).toMatchObject({
      read: 5,
      imported: 2,
      deduped: 1,
      partial_day_excluded: 1,
    });
    const steps = vault.store.listMetricPoints(
      vault.store.handle("health"),
      "steps",
      ["secret"],
      "1970-01-01T00:00:00.000Z",
    );
    expect(steps).toEqual([{ value: 5000, ts: "2024-11-04T12:00:00.000Z" }]);
    const sleep = vault.store.listMetricPoints(
      vault.store.handle("health"),
      "sleep_minutes",
      ["secret"],
      "1970-01-01T00:00:00.000Z",
    );
    expect(sleep).toEqual([{ value: 480, ts: "2024-11-04T12:00:00.000Z" }]);
  });

  it("prefers Garmin over iPhone and Apple Watch over Garmin", async () => {
    const garminPhone = writeXml(`
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Garmin Connect" unit="count" startDate="2024-11-04 10:00:00 +0100" value="6000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="iPhone" device="HKDevice model:iPhone" unit="count" startDate="2024-11-04 12:00:00 +0100" value="3000"/>
`);
    expect(await vault.importAppleHealth({ file: garminPhone })).toMatchObject({
      imported: 1,
      deduped: 1,
    });
    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([{ value: 6000, ts: "2024-11-04T12:00:00.000Z" }]);

    const watchGarmin = writeXml(
      `
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Garmin Connect" unit="count" startDate="2024-11-05 10:00:00 +0100" value="9000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" device="HKDevice model:Watch" unit="count" startDate="2024-11-05 12:00:00 +0100" value="5000"/>
`,
      false,
      "2024-11-06 12:00:00 +0000",
    );
    expect(await vault.importAppleHealth({ file: watchGarmin })).toMatchObject({
      imported: 1,
      deduped: 1,
    });
    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([
      { value: 6000, ts: "2024-11-04T12:00:00.000Z" },
      { value: 5000, ts: "2024-11-05T12:00:00.000Z" },
    ]);
  });

  it("tie-breaks wearables by sourceName independent of XML record order", async () => {
    const bodyGarminFirst = `
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Garmin Connect" unit="count" startDate="2024-11-04 10:00:00 +0100" value="1000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Oura" unit="count" startDate="2024-11-04 11:00:00 +0100" value="7000"/>
`;
    const bodyOuraFirst = `
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Oura" unit="count" startDate="2024-11-04 11:00:00 +0100" value="7000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Garmin Connect" unit="count" startDate="2024-11-04 10:00:00 +0100" value="1000"/>
`;
    const aFirst = writeXml(bodyGarminFirst);
    expect(await vault.importAppleHealth({ file: aFirst })).toMatchObject({
      imported: 1,
      deduped: 1,
    });
    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([{ value: 1000, ts: "2024-11-04T12:00:00.000Z" }]);

    vault.close();
    vault = openVault(path.join(dir, "vault-b"), Buffer.from("unit-test-master-apple"));
    const bFirst = writeXml(bodyOuraFirst, false, "2024-11-06 12:00:00 +0000");
    // Same tier + same count → lexicographically smaller "Garmin Connect" wins (1000).
    expect(await vault.importAppleHealth({ file: bFirst })).toMatchObject({
      imported: 1,
      deduped: 1,
    });
    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([{ value: 1000, ts: "2024-11-04T12:00:00.000Z" }]);
  });

  it("replaces an unfrozen daily total and conflicts once the week is frozen", async () => {
    const first = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0100" value="5000"/>`,
      false,
      "2024-11-10 12:00:00 +0000",
    );
    expect(await vault.importAppleHealth({ file: first })).toMatchObject({
      imported: 1,
      replaced: 0,
    });
    const richer = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0100" value="2000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 18:00:00 +0100" value="4000"/>`,
      false,
      "2024-11-15 12:00:00 +0000",
    );
    expect(await vault.importAppleHealth({ file: richer })).toMatchObject({
      imported: 0,
      replaced: 1,
    });
    const points = vault.store.listMetricPoints(
      vault.store.handle("health"),
      "steps",
      ["secret"],
      "1970-01-01T00:00:00.000Z",
    );
    expect(points).toEqual([{ value: 6000, ts: "2024-11-04T12:00:00.000Z" }]);

    vault.store.freezeWeek(vault.store.handle("health"), {
      metric: "steps",
      week: "2024-W45",
      max_sensitivity: "secret",
      min_bucket_size: 5,
      not_before: "2024-11-04T00:00:00.000Z",
      count: 5,
      avg: 6000,
      frozen_at: "2024-12-01T00:00:00.000Z",
    });
    const evenRicher = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0100" value="9000"/>`,
      false,
      "2024-11-20 12:00:00 +0000",
    );
    await expect(vault.importAppleHealth({ file: evenRicher })).rejects.toThrow(
      /conflicting value/,
    );
    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([{ value: 6000, ts: "2024-11-04T12:00:00.000Z" }]);
  });

  it("refuses two heart_rate samples at the same instant in one file", async () => {
    const file = writeXml(`
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:00:00 +0000" value="60"/>
  <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2024-11-04 09:00:00 +0000" value="199"/>
`);
    await expect(vault.importAppleHealth({ file })).rejects.toThrow(
      /conflicting value/,
    );
    expect(
      vault.store.metricStats(
        vault.store.handle("health"),
        "heart_rate",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ).count,
    ).toBe(0);
    const verified = vault.audit.verify();
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error("audit broken");
    expect(
      verified.entries
        .filter((e) => e.token_id === APPLE_HEALTH_AUDIT_TOKEN_ID)
        .map((e) => e.decision)
        .at(-1),
    ).toBe("deny");
  });

  it(
    "surfaces a conflicting heart_rate reimport as a clean deny (no stack), with no extra rows",
    async () => {
      const N = 50_000;
      const file = path.join(dir, "50k.xml");
      await writeSyntheticExport(file, N);
      const first = await vault.importAppleHealth({ file,
        todayUtcDay: "2000-01-20",
      });
      expect(first.imported).toBe(N);
      const before = vault.store.metricStats(
        vault.store.handle("health"),
        "heart_rate",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ).count;

      // Rewrite: last Record reuses the first sample's date with a different value.
      // Point metrics must refuse even when the week is unfrozen (R2 / Sécu QA).
      const raw = readFileSync(file, "utf8");
      const marker = "\n  <ExportDate";
      const cut = raw.lastIndexOf(marker);
      expect(cut).toBeGreaterThan(0);
      const head = raw.slice(0, cut);
      const lastOpen = head.lastIndexOf("<Record ");
      expect(lastOpen).toBeGreaterThan(0);
      const conflict =
        head.slice(0, lastOpen) +
        `<Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2000-01-01 00:00:00 +0000" value="199"/>` +
        raw.slice(cut);
      const conflictFile = path.join(dir, "50k-conflict.xml");
      writeFileSync(conflictFile, conflict);

      let threw: unknown;
      try {
        await vault.importAppleHealth({ file: conflictFile,
          todayUtcDay: "2000-01-20",
        });
      } catch (err) {
        threw = err;
      }
      expect(threw).toBeInstanceOf(AppleHealthImportError);
      expect(String(threw)).toMatch(/conflicting value/);
      expect(String(threw)).not.toMatch(/at Object\.|sax\.js|stack/i);

      const after = vault.store.metricStats(
        vault.store.handle("health"),
        "heart_rate",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ).count;
      expect(after).toBe(before);

      const verified = vault.audit.verify();
      expect(verified.ok).toBe(true);
      if (!verified.ok) throw new Error("audit broken");
      const decisions = verified.entries
        .filter((e) => e.token_id === APPLE_HEALTH_AUDIT_TOKEN_ID)
        .map((e) => e.decision);
      expect(decisions.at(-1)).toBe("deny");
    },
    120_000,
  );

  it("refuses an import without ExportDate and audits deny", async () => {
    const file = path.join(dir, "no-export-date.xml");
    writeFileSync(
      file,
      `<?xml version="1.0"?>\n<HealthData locale="en_US">
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-05 10:00:00 +0000" value="5000"/>
</HealthData>\n`,
    );
    await expect(
      vault.importAppleHealth({ file,
        todayUtcDay: "2024-11-06",
      }),
    ).rejects.toThrow(/ExportDate is required/);
    const verified = vault.audit.verify();
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error("audit broken");
    const decisions = verified.entries
      .filter((e) => e.token_id === APPLE_HEALTH_AUDIT_TOKEN_ID)
      .map((e) => e.decision);
    expect(decisions.at(-1)).toBe("deny");
  });

  it("refuses an ExportDate later than now + 5 min and audits deny", async () => {
    const file = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="4000"/>`,
      false,
      "2099-01-01 00:00:00 +0000",
    );
    await expect(
      vault.importAppleHealth({
        file,
        todayUtcDay: "2024-11-05",
        now: new Date("2026-12-30T00:00:00Z"),
      }),
    ).rejects.toThrow(
      futureExportDateMessage("2099-01-01 00:00:00 +0000", new Date("2026-12-30T00:00:00Z")),
    );
    expect(
      futureExportDateMessage("2099-01-01 00:00:00 +0000", new Date("2026-12-30T00:00:00Z")),
    ).toContain("export 2099-01-01 00:00:00 +0000");
    expect(
      futureExportDateMessage("2099-01-01 00:00:00 +0000", new Date("2026-12-30T00:00:00Z")),
    ).toContain(`server ${formatServerClock(new Date("2026-12-30T00:00:00Z"))}`);
    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([]);
    const verified = vault.audit.verify();
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error("audit broken");
    expect(
      verified.entries
        .filter((e) => e.token_id === APPLE_HEALTH_AUDIT_TOKEN_ID)
        .map((e) => e.decision)
        .at(-1),
    ).toBe("deny");
  });

  it("refuses ExportDate offset +1500 and a file with two ExportDate tags", async () => {
    const offset = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="4000"/>`,
      false,
      "2024-11-06 12:00:00 +1500",
    );
    await expect(vault.importAppleHealth({ file: offset })).rejects.toThrow(
      /ExportDate offset out of range/,
    );
    const multi = path.join(dir, "two-export-dates.xml");
    writeFileSync(
      multi,
      `<?xml version="1.0"?>\n<HealthData locale="en_US">
  <ExportDate value="2024-11-06 12:00:00 +0000"/>
  <ExportDate value="2024-11-07 12:00:00 +0000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="4000"/>
</HealthData>\n`,
    );
    await expect(vault.importAppleHealth({ file: multi })).rejects.toThrow(/multiple ExportDate/);
    const lower = path.join(dir, "lower-export-date.xml");
    writeFileSync(
      lower,
      `<?xml version="1.0"?>\n<HealthData locale="en_US">
  <exportdate value="2024-11-06 12:00:00 +0000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="4000"/>
</HealthData>\n`,
    );
    await expect(vault.importAppleHealth({ file: lower })).rejects.toThrow(
      /ExportDate tag case is invalid/,
    );
    const upper = path.join(dir, "upper-export-date.xml");
    writeFileSync(
      upper,
      `<?xml version="1.0"?>\n<HealthData locale="en_US">
  <EXPORTDATE value="2024-11-06 12:00:00 +0000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="4000"/>
</HealthData>\n`,
    );
    await expect(vault.importAppleHealth({ file: upper })).rejects.toThrow(
      /ExportDate tag case is invalid/,
    );
  });

  it("keeps the last local day open when ExportDate is before that day's end in LA", async () => {
    // ExportDate 2024-12-30 07:30 UTC; LA end of 2024-12-29 is 08:00 UTC → day not closed.
    const file = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-12-28 10:00:00 -0800" value="4000"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-12-29 10:00:00 -0800" value="5000"/>`,
      false,
      "2024-12-30 07:30:00 +0000",
    );
    const report = await vault.importAppleHealth({ file,
      todayUtcDay: "2024-12-30",
    });
    expect(report).toMatchObject({ imported: 1, partial_day_excluded: 1 });
    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([{ value: 4000, ts: "2024-12-28T12:00:00.000Z" }]);
  });

  it("ignores an older ExportDate for the same derived day (stale_export_skipped)", async () => {
    const newer = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="1500"/>`,
      false,
      "2024-11-25 12:00:00 +0000",
    );
    expect(
      await vault.importAppleHealth({ file: newer,
        todayUtcDay: "2024-11-26",
      }),
    ).toMatchObject({ imported: 1, replaced: 0, stale_export_skipped: 0 });

    const older = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="1000"/>`,
      false,
      "2024-11-20 12:00:00 +0000",
    );
    expect(
      await vault.importAppleHealth({ file: older,
        todayUtcDay: "2024-11-26",
      }),
    ).toMatchObject({ imported: 0, replaced: 0, stale_export_skipped: 1 });

    const zeroOlder = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="0"/>`,
      false,
      "2024-11-06 12:00:00 +0000",
    );
    expect(
      await vault.importAppleHealth({ file: zeroOlder,
        todayUtcDay: "2024-11-26",
      }),
    ).toMatchObject({ imported: 0, replaced: 0, stale_export_skipped: 1 });

    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([{ value: 1500, ts: "2024-11-04T12:00:00.000Z" }]);
  });

  it("replaces a derived day from a newer ExportDate and audits replaced=N separately", async () => {
    const first = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="1000"/>`,
      false,
      "2024-11-10 12:00:00 +0000",
    );
    await vault.importAppleHealth({ file: first,
      todayUtcDay: "2024-11-20",
    });
    const second = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="2500"/>`,
      false,
      "2024-11-15 12:00:00 +0000",
    );
    expect(
      await vault.importAppleHealth({ file: second,
        todayUtcDay: "2024-11-20",
      }),
    ).toMatchObject({ imported: 0, replaced: 1, stale_export_skipped: 0 });
    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([{ value: 2500, ts: "2024-11-04T12:00:00.000Z" }]);
    const verified = vault.audit.verify();
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error("audit broken");
    const ids = verified.entries.map((e) => e.token_id);
    expect(ids.filter((id) => id === APPLE_HEALTH_AUDIT_TOKEN_ID).length).toBeGreaterThanOrEqual(2);
    expect(ids).toContain(`${APPLE_HEALTH_AUDIT_TOKEN_ID}:replaced=1`);
  });

  it("advances export_at when a newer export repeats the same derived value", async () => {
    const first = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="1000"/>`,
      false,
      "2024-11-20 12:00:00 +0000",
    );
    expect(
      await vault.importAppleHealth({ file: first, todayUtcDay: "2024-11-26" }),
    ).toMatchObject({ imported: 1, duplicates: 0 });
    const sameNewer = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="1000"/>`,
      false,
      "2024-11-25 12:00:00 +0000",
    );
    expect(
      await vault.importAppleHealth({ file: sameNewer, todayUtcDay: "2024-11-26" }),
    ).toMatchObject({ imported: 0, duplicates: 1, replaced: 0 });
    const intermediate = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="800"/>`,
      false,
      "2024-11-22 12:00:00 +0000",
    );
    expect(
      await vault.importAppleHealth({ file: intermediate, todayUtcDay: "2024-11-26" }),
    ).toMatchObject({ imported: 0, replaced: 0, stale_export_skipped: 1 });
    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([{ value: 1000, ts: "2024-11-04T12:00:00.000Z" }]);
  });

  it("rolls back a derived replace when the in-transaction audit write fails", async () => {
    const first = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="1000"/>`,
      false,
      "2024-11-10 12:00:00 +0000",
    );
    await vault.importAppleHealth({ file: first, todayUtcDay: "2024-11-20" });
    const richer = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="800"/>`,
      false,
      "2024-11-15 12:00:00 +0000",
    );
    const audit = vault.audit;
    const orig = audit.appendNow.bind(audit);
    audit.appendNow = (entry) => {
      if (entry.token_id.startsWith(APPLE_HEALTH_AUDIT_TOKEN_ID)) {
        throw new Error("audit write failed");
      }
      return orig(entry);
    };
    await expect(
      vault.importAppleHealth({ file: richer, todayUtcDay: "2024-11-20" }),
    ).rejects.toThrow(/audit write failed|import failed/);
    audit.appendNow = orig;
    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([{ value: 1000, ts: "2024-11-04T12:00:00.000Z" }]);
  });

  it("never replaces a raw apple-health point, even with --allow-older-export", async () => {
    vault.store.importRecords(
      vault.store.handle("health"),
      [
        {
          kind: "metric",
          id: "raw-steps",
          sensitivity: "secret",
          source: "apple-health",
          occurred_at: "2024-11-04T12:00:00.000Z",
          fields: { metric: "steps", value: 777, ts: "2024-11-04T12:00:00.000Z" },
        },
      ],
      () => new Error("conflict"),
      () => undefined,
    );
    const file = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="5000"/>`,
      false,
      "2024-11-10 12:00:00 +0000",
    );
    expect(
      await vault.importAppleHealth({
        file,
        todayUtcDay: "2024-11-11",
        allowOlderExport: true,
      }),
    ).toMatchObject({
      imported: 0,
      replaced: 0,
      manual_point_kept: 1,
      excluded_days: { manual_point_kept: 1 },
    });
    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([{ value: 777, ts: "2024-11-04T12:00:00.000Z" }]);
  });

  it("forces an older export only with allowOlderExport and audits forced=N", async () => {
    const newer = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="1500"/>`,
      false,
      "2024-11-25 12:00:00 +0000",
    );
    await vault.importAppleHealth({ file: newer, todayUtcDay: "2024-11-26" });
    const older = writeXml(
      `<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" startDate="2024-11-04 10:00:00 +0000" value="900"/>`,
      false,
      "2024-11-20 12:00:00 +0000",
    );
    expect(
      await vault.importAppleHealth({
        file: older,
        todayUtcDay: "2024-11-26",
        allowOlderExport: true,
      }),
    ).toMatchObject({
      imported: 0,
      replaced: 0,
      forced_older: 1,
      stale_export_skipped: 0,
      excluded_days: { forced_older: 1, stale_export_skipped: 0 },
    });
    expect(
      vault.store.listMetricPoints(
        vault.store.handle("health"),
        "steps",
        ["secret"],
        "1970-01-01T00:00:00.000Z",
      ),
    ).toEqual([{ value: 900, ts: "2024-11-04T12:00:00.000Z" }]);
    const verified = vault.audit.verify();
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error("audit broken");
    expect(verified.entries.map((e) => e.token_id)).toContain(
      `${APPLE_HEALTH_AUDIT_TOKEN_ID}:allow-older-export:forced=1`,
    );
  });

  it("refuses reserved or invalid CSV sources after normalize", () => {
    const csv = path.join(dir, "reserved.csv");
    writeFileSync(csv, "occurred_at,metric,value\n2024-11-04T12:00:00.000Z,steps,1\n");
    for (const source of [
      "apple-health",
      "Apple-Health",
      "apple-health ",
      "apple_health",
      "apple.health",
      "applehealth",
    ]) {
      expect(() =>
        vault.importCsv({
          domain: "health",
          source,
          sensitivity: "secret",
          file: csv,
        }),
      ).toThrow(/reserved/);
    }
    for (const source of ["аpple-health", "apple\u2011health"]) {
      expect(() =>
        vault.importCsv({
          domain: "health",
          source,
          sensitivity: "secret",
          file: csv,
        }),
      ).toThrow(/invalid --source/);
    }
  });

  it("refuses reserved source apple-health for mint-ingest and /ingest body", async () => {
    expect(() => vault.tokens.mintIngest("health", "apple-health", "2099-01-01T00:00:00Z")).toThrow(
      /reserved/,
    );
    const { token } = vault.tokens.mintIngest("health", "watch", "2099-01-01T00:00:00Z");
    expect(
      await vault.ingestEvent(
        token,
        JSON.stringify({
          domain: "health",
          source: "apple-health",
          sensitivity: "secret",
          occurred_at: "2024-11-04T12:00:00.000Z",
          metrics: { steps: 1 },
        }),
      ),
    ).toEqual({ ok: false, status: 403 });
  });
});

function writeChunk(stream: NodeJS.WritableStream, data: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const ok = stream.write(data, (err) => {
      if (err) reject(err);
    });
    if (ok) resolve();
    else stream.once("drain", () => resolve());
  });
}

async function writeSyntheticExport(file: string, n: number): Promise<void> {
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

describe("Apple Health memory budget (1M retained rows)", () => {
  it(
    "streams 1M records under a fixed RSS budget (<512 MiB peak delta)",
    async () => {
      // Budget: peak RSS − baseline during a single streaming import.
      // 512 MiB covers sax buffers + 64 MiB SQLCipher cache; pre-fix held three
      // full arrays and re-prepared INSERT per row (multi-GB RSS).
      // CLI bench on the same machine: ~63s / ~290 MiB peak absolute RSS.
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
      try {
        const report = await vault.importAppleHealth({ file });
        expect(report.imported).toBe(N);
        expect(report.read).toBe(N);
      } finally {
        clearInterval(timer);
      }
      const importMs = Date.now() - t0;
      const importPeakDelta = peak - baseline;
      expect(importPeakDelta).toBeLessThan(BUDGET_BYTES);
      expect(importMs).toBeLessThan(5 * 60_000);
      process.stdout.write(
        `${JSON.stringify({
          n: N,
          importMs,
          importPeakDeltaMiB: Math.round(importPeakDelta / 1024 / 1024),
          budgetMiB: 512,
        })}\n`,
      );
    },
    6 * 60_000,
  );
});
