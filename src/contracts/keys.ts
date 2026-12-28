/**
 * HKDF info strings — single source of truth.
 * Must stay identical to harness CRYPTO (proven by equality test).
 * Harness crypto-probe re-derives with these exact strings.
 */
export const HKDF = {
  salt: "tonacle-v1-salt",
  domainInfo: (domain: string) => `tonacle-domain:${domain}` as const,
  auditInfo: "tonacle-audit-hmac",
  length: 32,
} as const;

export const SQLCIPHER = {
  cipher: "sqlcipher",
} as const;

/**
 * Master-key material sources frozen by harness B7.
 * Forbidden: argv plaintext (`--master-key`), env `TONACLE_MASTER_KEY` / `MASTER_KEY`.
 */
export type MasterKeySource =
  | { readonly via: "file"; readonly path: string; readonly mode: 0o600 }
  | { readonly via: "fd"; readonly fd: number }
  | { readonly via: "stdin" };

/**
 * Future OS keyring / Argon2id passphrase paths (reserved — not implemented in T0).
 */
export type FutureKeyMaterial =
  | { readonly via: "os_keyring"; readonly service: "tonacle"; readonly account: string }
  | { readonly via: "argon2id_passphrase"; readonly salt: Uint8Array };

export type DerivedDomainKey = {
  readonly domainKey: Uint8Array;
  readonly auditHmacKey: Uint8Array;
};

/**
 * Port: obtain master key and derive per-domain + audit HMAC keys via HKDF-SHA256.
 * No caching of capability-token verification results — see CapabilityTokenPort.
 */
export interface KeyProvider {
  resolveMasterKey(source: MasterKeySource): Promise<Uint8Array>;
  deriveKeys(master: Uint8Array, domain: string): DerivedDomainKey;
}
