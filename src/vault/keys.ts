import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import type { KeyProvider } from "../contracts/keys.js";
import {
  deriveAuditChainHmacKey,
  deriveAuditKey,
  deriveDomainKey,
} from "../storage/sqlcipher.js";

function errnoCode(err: unknown): string | undefined {
  if (err !== null && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/**
 * Open `--master-key-file` with `O_NOFOLLOW|O_NONBLOCK`, then `fstat` on the
 * open descriptor: regular file only, mode 0400 or 0600.
 *
 * Compose secrets are bind-mounted regular files (not symlinks), so this
 * path works for `/run/secrets/master_key`. A symlink final path element is
 * refused (`ELOOP`).
 */
function readKeyFile(file: string): string {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = errnoCode(err);
    if (code === "EACCES") {
      throw new Error("master key file not readable");
    }
    if (code === "ELOOP") {
      throw new Error("master key file must be a regular file (symlinks refused)");
    }
    throw new Error("master key file must be a regular file (symlinks refused)");
  }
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
