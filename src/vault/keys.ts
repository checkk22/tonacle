import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import type { KeyProvider } from "../contracts/keys.js";
import {
  deriveAuditChainHmacKey,
  deriveAuditKey,
  deriveDomainKey,
} from "../storage/sqlcipher.js";

function readKeyFile(file: string, mode: number): string {
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== mode) {
      throw new Error("master key file must be a regular file with mode 0600");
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
        ? readKeyFile(source.path, source.mode)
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
