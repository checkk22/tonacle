import path from "node:path";
import { DATA_FILES, type Domain } from "../contracts/domain.js";
import {
  __brandDomainDb,
  type DomainDb,
} from "../contracts/domain-db.js";

export type { DomainDb } from "../contracts/domain-db.js";

export type DomainDbFactory = {
  open<D extends Domain>(domain: D, filePath: string): DomainDb<D>;
};

function assertDomainFileName<D extends Domain>(domain: D, filePath: string): void {
  const expected = DATA_FILES[domain];
  const base = path.basename(filePath);
  if (base !== expected) {
    throw new Error(
      `domain "${domain}" requires file "${expected}", got "${base}"`,
    );
  }
}

/** Sole runtime factory for branded handles (no network / SQL here). */
export function createDomainDbFactory(): DomainDbFactory {
  return {
    open<D extends Domain>(domain: D, filePath: string): DomainDb<D> {
      assertDomainFileName(domain, filePath);
      return __brandDomainDb(domain, filePath);
    },
  };
}

export function openDomainDb<D extends Domain>(
  domain: D,
  filePath: string,
): DomainDb<D> {
  return createDomainDbFactory().open(domain, filePath);
}
