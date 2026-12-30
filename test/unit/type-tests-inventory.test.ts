import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const typeTestsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../src/contracts/__type_tests__",
);

const REQUIRED_PROOFS = [
  {
    file: "branded-db.ts",
    needles: ['DomainDb<"finance"> is not assignable'],
  },
  {
    file: "policy-kinds.ts",
    needles: ["kinds must be a non-empty tuple"],
  },
  {
    file: "policy-sliding.ts",
    needles: ["sliding_weeks is forbidden on absolute / all policies"],
  },
  {
    file: "allowed-fields.ts",
    needles: ["unknown field path", "raw_notes is ingest-only"],
  },
  {
    file: "opaque-denial.ts",
    needles: ["non-branded object is not assignable"],
  },
  {
    file: "ingest-token.ts",
    needles: ["ingest token requires domain"],
  },
  {
    file: "verified-token-request.ts",
    needles: ["VerifiedToken for request A cannot be used with request B"],
  },
  {
    file: "apple-health-source.ts",
    needles: ["reserved Apple Health source is a literal, not a free string"],
  },
] as const;

describe("@ts-expect-error type proofs inventory", () => {
  it("lists every required impossibility proof", () => {
    const files = readdirSync(typeTestsDir).filter((f) => f.endsWith(".ts"));
    expect(files.sort()).toEqual(
      [...REQUIRED_PROOFS.map((p) => p.file)].sort(),
    );

    for (const proof of REQUIRED_PROOFS) {
      const src = readFileSync(path.join(typeTestsDir, proof.file), "utf8");
      expect(src).toContain("@ts-expect-error");
      for (const needle of proof.needles) {
        expect(src).toContain(needle);
      }
    }
  });
});
