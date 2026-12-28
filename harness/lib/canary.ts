import {
  CANARY_IBAN,
  CANARY_RAW_NOTES,
  CANARY_SECRET,
  TEST_MASTER_PASSPHRASE,
} from "./contract.js";
import { fileContainsAscii, walkFiles } from "./disk.js";

export type CanaryHit = {
  where: string;
  needle: string;
};

function b64(s: string): string {
  return Buffer.from(s, "utf8").toString("base64");
}

function hex(s: string): string {
  return Buffer.from(s, "utf8").toString("hex");
}

function expandSecretNeedles(
  label: string,
  value: string,
): Array<{ label: string; value: string }> {
  return [
    { label, value },
    { label: `${label}/b64`, value: b64(value) },
    { label: `${label}/hex`, value: hex(value) },
  ];
}

/**
 * Scenario C: after each scenario, canaries must not appear in captured outputs or on disk.
 * Also checks base64 and hex encodings of tokens and the master passphrase (D-5).
 */
export function findCanaryLeaks(opts: {
  chunks: Array<{ where: string; text: string }>;
  dataDir?: string;
  tokens?: string[];
}): CanaryHit[] {
  const hits: CanaryHit[] = [];
  const needles: Array<{ label: string; value: string }> = [
    ...expandSecretNeedles("CANARY_SECRET", CANARY_SECRET),
    ...expandSecretNeedles("IBAN", CANARY_IBAN),
    ...expandSecretNeedles("CANARY_RAW_NOTES", CANARY_RAW_NOTES),
    ...expandSecretNeedles("master_passphrase", TEST_MASTER_PASSPHRASE),
    { label: "raw_notes", value: "raw_notes" },
  ];
  for (const t of opts.tokens ?? []) {
    if (t.length >= 8) {
      needles.push(...expandSecretNeedles("raw_token", t));
    }
  }

  for (const chunk of opts.chunks) {
    for (const n of needles) {
      if (chunk.text.includes(n.value)) {
        hits.push({ where: chunk.where, needle: n.label });
      }
    }
  }

  if (opts.dataDir) {
    for (const file of walkFiles(opts.dataDir)) {
      for (const n of needles) {
        if (fileContainsAscii(file, n.value)) {
          hits.push({ where: file, needle: n.label });
        }
      }
    }
  }

  return hits;
}

export function assertNoCanaryLeaks(
  opts: Parameters<typeof findCanaryLeaks>[0],
): void {
  const hits = findCanaryLeaks(opts);
  if (hits.length > 0) {
    const detail = hits.map((h) => `${h.needle} in ${h.where}`).join("; ");
    throw new Error(`Canary leak detected: ${detail}`);
  }
}
