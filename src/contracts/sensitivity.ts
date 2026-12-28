import { z } from "zod";

export const SENSITIVITY_LEVELS = [
  "public",
  "internal",
  "secret",
  "top_secret",
] as const;

export type Sensitivity = (typeof SENSITIVITY_LEVELS)[number];

export const SensitivitySchema = z.enum(SENSITIVITY_LEVELS);

export const SENSITIVITY_RANK = {
  public: 0,
  internal: 1,
  secret: 2,
  top_secret: 3,
} as const satisfies Record<Sensitivity, number>;

/**
 * Effective sensitivity after applying the domain/kind floor.
 * An ingest event may not lower the floor — only raise or keep it.
 */
export function effectiveSensitivity(
  floor: Sensitivity,
  event: Sensitivity,
): Sensitivity {
  return SENSITIVITY_RANK[event] >= SENSITIVITY_RANK[floor] ? event : floor;
}
