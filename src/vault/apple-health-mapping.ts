/**
 * Closed HealthKit → tonacle metric table.
 * Unknown types and units are ignored (counted by type), never guessed.
 * Target metric names must satisfy `METRIC_NAME_RE` (same grammar as CSV / ingest).
 */
import { isMetricName } from "../contracts/metric-name.js";
import type { Sensitivity } from "../contracts/sensitivity.js";

export const APPLE_HEALTH_TYPES = [
  "HKQuantityTypeIdentifierHeartRate",
  "HKQuantityTypeIdentifierRestingHeartRate",
  "HKQuantityTypeIdentifierStepCount",
  "HKQuantityTypeIdentifierBodyMass",
  "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
  "HKCategoryTypeIdentifierSleepAnalysis",
] as const;

export type AppleHealthType = (typeof APPLE_HEALTH_TYPES)[number];

export type MappedMetric = {
  readonly metric: string;
  readonly sensitivity: Sensitivity;
  /** Quantity types that cannot be negative reject signed values before convert. */
  readonly allowNegative: boolean;
  /** Convert a raw HealthKit value in `unit` into the canonical unit. */
  readonly convert: (value: number, unit: string) => number | undefined;
};

const identity =
  (canonical: string) =>
  (value: number, unit: string): number | undefined =>
    unit === canonical ? value : undefined;

const bodyMassKg = (value: number, unit: string): number | undefined => {
  if (unit === "kg") return value;
  if (unit === "g") return value / 1000;
  if (unit === "lb") return value * 0.45359237;
  return undefined;
};

/** Asleep category values → duration in minutes from start/end. */
export const SLEEP_ASLEEP_VALUES = new Set([
  "HKCategoryValueSleepAnalysisAsleep",
  "HKCategoryValueSleepAnalysisAsleepUnspecified",
  "HKCategoryValueSleepAnalysisAsleepCore",
  "HKCategoryValueSleepAnalysisAsleepDeep",
  "HKCategoryValueSleepAnalysisAsleepREM",
]);

/**
 * Quantity types map value+unit; sleep uses start/end duration (unit ignored).
 * Canonical units: bpm, count, kg, ms, min.
 */
export const APPLE_HEALTH_MAP = {
  HKQuantityTypeIdentifierHeartRate: {
    metric: "heart_rate",
    sensitivity: "secret",
    allowNegative: false,
    convert: identity("count/min"),
  },
  HKQuantityTypeIdentifierRestingHeartRate: {
    metric: "resting_heart_rate",
    sensitivity: "secret",
    allowNegative: false,
    convert: identity("count/min"),
  },
  HKQuantityTypeIdentifierStepCount: {
    metric: "steps",
    sensitivity: "secret",
    allowNegative: false,
    convert: identity("count"),
  },
  HKQuantityTypeIdentifierBodyMass: {
    metric: "body_mass",
    sensitivity: "secret",
    allowNegative: false,
    convert: bodyMassKg,
  },
  HKQuantityTypeIdentifierHeartRateVariabilitySDNN: {
    metric: "hrv_sdnn",
    sensitivity: "secret",
    allowNegative: false,
    convert: identity("ms"),
  },
  HKCategoryTypeIdentifierSleepAnalysis: {
    metric: "sleep_minutes",
    sensitivity: "secret",
    allowNegative: false,
    /** Sleep convert is unused; duration is derived from start/end. */
    convert: () => undefined,
  },
} as const satisfies Record<AppleHealthType, MappedMetric>;

for (const entry of Object.values(APPLE_HEALTH_MAP)) {
  if (!isMetricName(entry.metric)) {
    throw new Error(`Apple Health map metric fails METRIC_NAME_RE: ${entry.metric}`);
  }
}

export function isAppleHealthType(type: string): type is AppleHealthType {
  return Object.hasOwn(APPLE_HEALTH_MAP, type);
}
