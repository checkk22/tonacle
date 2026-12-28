import type { Domain } from "../contracts/domain.js";
import {
  __brandDomainDb,
  type DomainDb,
} from "../contracts/domain-db.js";

export type { DomainDb } from "../contracts/domain-db.js";

export type DomainDbFactory = {
  open<D extends Domain>(domain: D, filePath: string): DomainDb<D>;
};

/** Sole runtime factory for branded handles (no network / SQL here). */
export function createDomainDbFactory(): DomainDbFactory {
  return {
    open<D extends Domain>(domain: D, filePath: string): DomainDb<D> {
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
