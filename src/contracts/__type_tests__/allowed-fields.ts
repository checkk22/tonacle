import { metricAllowedFields } from "../policy.js";

const ok = metricAllowedFields(["value", "ts"]);
void ok;

// @ts-expect-error unknown field path is not a MetricFieldPath
metricAllowedFields(["value", "iban_cleartext"]);
