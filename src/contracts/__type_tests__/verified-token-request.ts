import type { DomainDb } from "../domain-db.js";
import type { AggregatePort } from "../ports.js";
import type {
  IngestCapabilityToken,
  McpCapabilityToken,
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

declare const aggregatePort: AggregatePort;
declare const db: DomainDb<"health">;
declare const mcpForA: VerifiedToken<McpCapabilityToken, typeof reqA>;
const query = { db, metric: "m", min_bucket_size: 5 };

void aggregatePort.aggregate({ ...query, requestId: reqA, verified: mcpForA });
// @ts-expect-error AggregateQuery rejects a VerifiedToken from another request
void aggregatePort.aggregate({ ...query, requestId: reqB, verified: mcpForA });
