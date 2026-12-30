import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("README audit live-check limits (R1)", () => {
  it("documents that serve-time checks tip/count only", () => {
    const readme = readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../README.md"),
      "utf8",
    );
    expect(readme).toContain("ne contrôle que la **pointe** et le **compte**");
    expect(readme).toContain("altération au milieu de la chaîne");
    expect(readme).toContain("MAC de préfixe externe viendra plus tard");
  });
});
