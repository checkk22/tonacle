import type { Domain } from "./domain.js";

declare const domainDbBrand: unique symbol;

/**
 * Branded per-domain DB handle.
 * `DomainDb<"health">` is not assignable to `DomainDb<"finance">`.
 * Obtain handles only via the storage factory (`openDomainDb`).
 */
export type DomainDb<D extends Domain> = {
  readonly [domainDbBrand]: D;
  readonly domain: D;
  readonly filePath: string;
};

/** Typed operation bound to one domain — rejects cross-domain handles at compile time. */
export type DomainBoundOp<D extends Domain, R> = (db: DomainDb<D>) => R;

/** Internal constructor used only by src/storage — not a public capability. */
export function __brandDomainDb<D extends Domain>(
  domain: D,
  filePath: string,
): DomainDb<D> {
  return { domain, filePath } as DomainDb<D>;
}
