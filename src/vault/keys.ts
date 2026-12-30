import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import type { KeyProvider } from "../contracts/keys.js";
import {
  deriveAuditChainHmacKey,
  deriveAuditKey,
  deriveDomainKey,
} from "../storage/sqlcipher.js";

/** Owner-only modes: 0400 (compose secret) or 0600 (native serve). */
function readKeyFile(file: string): string {
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd);
    const perms = stat.mode & 0o777;
    if (!stat.isFile() || (perms !== 0o400 && perms !== 0o600)) {
      throw new Error("master key file must be a regular file with mode 0400 or 0600");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export const keyProvider: KeyProvider = {
  async resolveMasterKey(source) {
    const text =
      source.via === "file"
        ? readKeyFile(source.path)
        : readFileSync(source.via === "fd" ? source.fd : 0, "utf8");
    const key = text.trim();
    if (key.length === 0) throw new Error("master key is empty");
    return Buffer.from(key, "utf8");
  },
  deriveKeys(master, domain) {
    return {
      domainKey: deriveDomainKey(master, domain),
      auditDbKey: deriveAuditKey(master),
      auditChainHmacKey: deriveAuditChainHmacKey(master),
    };
  },
};
