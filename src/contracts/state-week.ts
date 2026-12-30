import { aggregateStride } from "./aggregate.js";
import type { Sensitivity } from "./sensitivity.js";

/** One state sample for closed-week publish eligibility (value + sensitivity band). */
export type StateWeekPoint = {
  readonly value: string;
  readonly sensitivity: Sensitivity;
};

/**
 * Closed-week state histogram that is safe to publish under `min_bucket_size`.
 *
 * Omits the whole week when any present value has total count in `(0, stride)`,
 * or when any present sensitivity band for a value has count in `(0, stride)`.
 * Eligibility uses every point; returned counts only sum `publishSensitivities`.
 */
export function stateWeekPublishableCounts(
  points: readonly StateWeekPoint[],
  policyMinBucket: number,
  publishSensitivities: readonly Sensitivity[],
): Record<string, number> | null {
  const stride = aggregateStride(policyMinBucket);
  const byValue = new Map<string, Map<Sensitivity, number>>();
  for (const point of points) {
    let bands = byValue.get(point.value);
    if (bands === undefined) {
      bands = new Map();
      byValue.set(point.value, bands);
    }
    bands.set(point.sensitivity, (bands.get(point.sensitivity) ?? 0) + 1);
  }
  for (const bands of byValue.values()) {
    let total = 0;
    for (const count of bands.values()) {
      total += count;
      if (count < stride) return null;
    }
    if (total < stride) return null;
  }
  const publish = new Set<Sensitivity>(publishSensitivities);
  const out: Record<string, number> = Object.create(null);
  let any = false;
  for (const [value, bands] of byValue) {
    let n = 0;
    for (const [sensitivity, count] of bands) {
      if (publish.has(sensitivity)) n += count;
    }
    if (n > 0) {
      out[value] = n;
      any = true;
    }
  }
  return any ? out : null;
}
