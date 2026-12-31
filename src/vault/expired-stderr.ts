import { normalizeInstant } from "../contracts/time.js";

const logged = new Set<string>();

/** Server stderr: first expiry refusal for this token id in this process. */
export function noteExpiredMcpToken(tokenId: string, expiresAt: string): void {
  if (logged.has(tokenId)) return;
  logged.add(tokenId);
  const when = normalizeInstant(expiresAt) ?? expiresAt;
  process.stderr.write(
    `jeton ${tokenId} expiré le ${when} ; relancer avec \`rotate-token\`\n`,
  );
}
