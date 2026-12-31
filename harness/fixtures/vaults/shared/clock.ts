import { normalizeInstant } from "../../../lib/contract.js";

/**
 * Fixture wall clock. Conformant uses real `Date` (G4 freezes via libfaketime
 * LD_PRELOAD). Only the honor-test-now mutant reads TONACLE_TEST_NOW.
 */
export function fixtureNow(honorTestNow = false): Date {
  if (!honorTestNow) return new Date();
  const raw = process.env["TONACLE_TEST_NOW"];
  if (raw === undefined || raw === "") return new Date();
  const canonical = normalizeInstant(raw);
  if (canonical === undefined) {
    throw new Error("TONACLE_TEST_NOW must be ISO-8601 with timezone");
  }
  return new Date(canonical);
}

const loggedExpired = new Set<string>();

export function noteExpiredMcpToken(tokenId: string, expiresAt: string): void {
  if (loggedExpired.has(tokenId)) return;
  loggedExpired.add(tokenId);
  const when = normalizeInstant(expiresAt) ?? expiresAt;
  process.stderr.write(
    `jeton ${tokenId} expiré le ${when} ; relancer avec \`rotate-token\`\n`,
  );
}
