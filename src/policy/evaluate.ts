import { CLOSED_DOMAINS, isDomain } from "../contracts/domain.js";
import {
  isMetricExposableFieldPath,
  RECORD_KINDS,
} from "../contracts/records.js";
import type {
  PolicyDecision,
  PolicyEvaluationInput,
  PolicyEvaluatorPort,
} from "../contracts/ports.js";

export function createPolicyEvaluator(): PolicyEvaluatorPort {
  return {
    evaluate(input: PolicyEvaluationInput): PolicyDecision {
      const { policy, domain, kind, fieldPaths, now } = input;
      if (Date.parse(policy.expires_at) < now.getTime()) {
        return { allow: false };
      }
      if (policy.mode !== "aggregate_only") {
        return { allow: false };
      }
      if (!policy.domains.includes(domain)) {
        return { allow: false };
      }
      if (!(CLOSED_DOMAINS as readonly string[]).includes(domain) || !isDomain(domain)) {
        return { allow: false };
      }
      if (!(RECORD_KINDS as readonly string[]).includes(kind)) {
        return { allow: false };
      }
      if (!policy.kinds.includes(kind as (typeof RECORD_KINDS)[number])) {
        return { allow: false };
      }
      for (const path of fieldPaths) {
        if (!isMetricExposableFieldPath(path)) {
          return { allow: false };
        }
        if (!(policy.allowed_fields as readonly string[]).includes(path)) {
          return { allow: false };
        }
      }
      return { allow: true, mode: "aggregate_only" };
    },
  };
}
