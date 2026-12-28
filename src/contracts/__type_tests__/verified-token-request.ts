import type {
  IngestCapabilityToken,
  RequestId,
  VerifiedToken,
} from "../tokens.js";
import { newRequestId } from "../tokens.js";

declare function needsVerifiedFor<R extends RequestId>(
  requestId: R,
  verified: VerifiedToken<IngestCapabilityToken, R>,
): void;

const reqA = newRequestId("req-a");
const reqB = newRequestId("req-b");

declare const verifiedForA: VerifiedToken<IngestCapabilityToken, typeof reqA>;

needsVerifiedFor(reqA, verifiedForA);

// @ts-expect-error VerifiedToken for request A cannot be used with request B
needsVerifiedFor(reqB, verifiedForA);
