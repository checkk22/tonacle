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
    needle: "DomainDb<\"finance\"> is not assignable",
  },
  {
    file: "policy-kinds.ts",
    needle: "kinds must be a non-empty tuple",
  },
  {
    file: "allowed-fields.ts",
    needle: "unknown field path",
  },
  {
    file: "opaque-denial.ts",
    needle: "non-branded object is not assignable",
  },
  {
    file: "ingest-token.ts",
    needle: "ingest token requires domain",
  },
  {
    file: "verified-token-request.ts",
    needle: "VerifiedToken for request A cannot be used with request B",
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
      expect(src).toContain(proof.needle);
    }
  });
});
