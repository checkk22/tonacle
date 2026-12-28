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

const STATIC_NEEDLES = [
  { label: "CANARY_SECRET", value: CANARY_SECRET },
  { label: "IBAN", value: CANARY_IBAN },
  { label: "raw_notes", value: "raw_notes" },
  { label: "master_passphrase", value: TEST_MASTER_PASSPHRASE },
] as const;

/**
 * Scenario C: after each scenario, canaries must not appear in captured outputs or on disk.
 * Token values are passed explicitly when known.
 */
export function findCanaryLeaks(opts: {
  chunks: Array<{ where: string; text: string }>;
  dataDir?: string;
  tokens?: string[];
}): CanaryHit[] {
  const hits: CanaryHit[] = [];
  const needles: Array<{ label: string; value: string }> = [...STATIC_NEEDLES];
  // raw_notes content itself
  needles.push({ label: "CANARY_RAW_NOTES", value: CANARY_RAW_NOTES });
  for (const t of opts.tokens ?? []) {
    if (t.length >= 8) needles.push({ label: "raw_token", value: t });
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
        // "raw_notes" as a column name inside encrypted ciphertext may false-positive;
        // for plaintext field name we still flag UTF-8 occurrences (encryption must hide them).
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
