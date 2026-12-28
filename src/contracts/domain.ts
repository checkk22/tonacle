/** Closed domain set — must stay identical to harness/lib/contract.ts CLOSED_DOMAINS. */
export const CLOSED_DOMAINS = ["health", "finance", "home", "docs"] as const;
export type Domain = (typeof CLOSED_DOMAINS)[number];

export function isDomain(value: string): value is Domain {
  return (CLOSED_DOMAINS as readonly string[]).includes(value);
}

export const DATA_FILES = {
  health: "health.db",
  finance: "finance.db",
  home: "home.db",
  docs: "docs.db",
  audit: "audit.db",
} as const satisfies Record<Domain | "audit", string>;
