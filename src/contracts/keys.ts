import type { Domain } from "./domain.js";

/**
 * HKDF info strings — single source of truth.
 * `salt` / `domainInfo` / `auditInfo` must stay identical to harness CRYPTO
 * (equality-tested). `auditChainInfo` is product-only: chain HMAC ≠ SQLCipher key.
 */
export const HKDF = {
  salt: "tonacle-v1-salt",
  domainInfo: (domain: Domain | string) => `tonacle-domain:${domain}` as const,
  /** Opens audit.db (aligned with harness crypto-probe deriveAuditKey). */
  auditInfo: "tonacle-audit-hmac",
  /** HMAC-SHA256 audit chain — distinct from audit.db SQLCipher key. */
  auditChainInfo: "tonacle-audit-chain-hmac",
  /** Opens control.db (hashed capability tokens) — distinct from the six T0 keys. */
  controlInfo: "tonacle-control",
  length: 32,
} as const;

/** Filename for the control plane SQLCipher DB (tokens). Not a domain DATA_FILES entry. */
export const CONTROL_DB_FILE = "control.db" as const;

export const SQLCIPHER = {
  cipher: "sqlcipher",
} as const;

/**
 * Master-key material sources frozen by harness B7.
 * Forbidden: argv plaintext (`--master-key`), env `TONACLE_MASTER_KEY` / `MASTER_KEY`.
 */
export type MasterKeySource =
  /** `mode` is documentary; on-disk perms must be 0400 or 0600 (see keys.ts). */
  | { readonly via: "file"; readonly path: string; readonly mode: 0o400 | 0o600 }
  | { readonly via: "fd"; readonly fd: number }
  | { readonly via: "stdin" };

export type FutureKeyMaterial =
  | { readonly via: "os_keyring"; readonly service: "tonacle"; readonly account: string }
  | { readonly via: "argon2id_passphrase"; readonly salt: Uint8Array };

export type DerivedKeys = {
  readonly domainKey: Uint8Array;
  readonly auditDbKey: Uint8Array;
  readonly auditChainHmacKey: Uint8Array;
};

export interface KeyProvider {
  resolveMasterKey(source: MasterKeySource): Promise<Uint8Array>;
  deriveKeys(master: Uint8Array, domain: Domain): DerivedKeys;
}
