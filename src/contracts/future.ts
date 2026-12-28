/**
 * Reserved invariants for later tranches — typed, not implemented.
 *
 * - FTS5 and sqlite-vec live in the same SQLCipher domain file.
 * - Policy filtering runs BEFORE scoring / retrieval ranking.
 * - Snippets are emitted only for policy-allowed fields.
 * - Domain blobs are AEAD-encrypted; `blob_hash` is never exposed on the wire.
 */

export type FutureFts5InDomainFile = {
  readonly engine: "fts5";
  readonly sameSqlCipherFileAsDomain: true;
};

export type FutureSqliteVecInDomainFile = {
  readonly engine: "sqlite-vec";
  readonly sameSqlCipherFileAsDomain: true;
};

export type FutureRetrievalPipeline = {
  readonly policyFilterBeforeScoring: true;
  readonly snippetsOnlyOnAllowedFields: true;
};

declare const aeadBlobBrand: unique symbol;

export type FutureAeadBlob = {
  readonly [aeadBlobBrand]: true;
  readonly ciphertext: Uint8Array;
  readonly nonce: Uint8Array;
  /** Intentionally absent on wire types — do not add blob_hash to public DTOs. */
};

/** Wire DTO for blobs: no blob_hash field exists on this type. */
export type FutureBlobWireDto = {
  readonly domain: string;
  readonly blob_id: string;
};

type AssertNoBlobHash<T> = "blob_hash" extends keyof T ? never : T;
export type FutureBlobWireDtoSafe = AssertNoBlobHash<FutureBlobWireDto>;

export type FutureInvariants = {
  readonly fts5: FutureFts5InDomainFile;
  readonly sqliteVec: FutureSqliteVecInDomainFile;
  readonly retrieval: FutureRetrievalPipeline;
  readonly blobs: FutureAeadBlob;
};
