import { z } from "zod";
import type { Domain } from "./domain.js";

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
 * Server-imposed minimum sensitivity by domain + kind.
 * An ingest event cannot lower below this floor.
 */
export const SENSITIVITY_FLOOR = {
  health: { metric: "secret", state: "secret" },
  finance: { metric: "top_secret", state: "top_secret" },
  home: { metric: "internal", state: "internal" },
  docs: { metric: "internal", state: "internal" },
} as const satisfies Record<
  Domain,
  { readonly metric: Sensitivity; readonly state: Sensitivity }
>;

declare const flooredSensitivityBrand: unique symbol;

/** Sensitivity that has already been raised to the domain/kind floor. */
export type FlooredSensitivity<
  D extends Domain = Domain,
  K extends keyof (typeof SENSITIVITY_FLOOR)[D] = keyof (typeof SENSITIVITY_FLOOR)[D],
> = {
  readonly [flooredSensitivityBrand]: { domain: D; kind: K };
  readonly value: Sensitivity;
};

export function applySensitivityFloor<
  D extends Domain,
  K extends keyof (typeof SENSITIVITY_FLOOR)[D] & string,
>(domain: D, kind: K, event: Sensitivity): FlooredSensitivity<D, K> {
  const floor = SENSITIVITY_FLOOR[domain][kind] as Sensitivity;
  const value =
    SENSITIVITY_RANK[event] >= SENSITIVITY_RANK[floor] ? event : floor;
  return { value } as FlooredSensitivity<D, K>;
}

export function effectiveSensitivity(
  floor: Sensitivity,
  event: Sensitivity,
): Sensitivity {
  return SENSITIVITY_RANK[event] >= SENSITIVITY_RANK[floor] ? event : floor;
}
