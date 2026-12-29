import type { AggregatePayload } from "../contracts/aggregate.js";
import type { AggregatePort, AggregateQuery } from "../contracts/ports.js";
import { SENSITIVITY_RANK, type Sensitivity } from "../contracts/sensitivity.js";
import type { RequestId } from "../contracts/tokens.js";
import type { DomainStore } from "../storage/domain-store.js";

function isSensitivity(value: string): value is Sensitivity {
  return value in SENSITIVITY_RANK;
}

export function createAggregatePort(store: DomainStore): AggregatePort {
  return {
    async aggregate<R extends RequestId>(
      query: AggregateQuery<R>,
    ): Promise<AggregatePayload | null> {
      if (query.verified.requestId !== query.requestId) {
        return null;
      }
      const policy = query.verified.token.policy;
      if (policy.mode !== "aggregate_only") {
        return null;
      }
      if (!policy.domains.includes(query.db.domain)) {
        return null;
      }
      const minBucket = Math.max(query.min_bucket_size, policy.min_bucket_size);
      const sealed = store.dbFor(query.db);
      let rows = sealed.selectMetricValues(query.metric);
      const maxSens = policy.max_sensitivity;
      if (maxSens) {
        const maxRank = SENSITIVITY_RANK[maxSens];
        rows = rows.filter((r) => {
          if (!isSensitivity(r.sensitivity)) return false;
          return SENSITIVITY_RANK[r.sensitivity] <= maxRank;
        });
      }
      if (rows.length < minBucket) {
        return null;
      }
      const values = rows.map((r) => r.value);
      const count = values.length;
      const min = Math.min(...values);
      const max = Math.max(...values);
      const avg = values.reduce((a, b) => a + b, 0) / count;
      return { count, avg, min, max, bucket: "all" };
    },
  };
}
