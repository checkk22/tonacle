import { metricAllowedFields } from "../policy.js";

const ok = metricAllowedFields(["value", "ts"]);
void ok;

// @ts-expect-error unknown field path is not a MetricExposableFieldPath
metricAllowedFields(["value", "iban_cleartext"]);

// @ts-expect-error raw_notes is ingest-only and not exposable via policy
metricAllowedFields(["value", "raw_notes"]);
