/**
 * Closed assertion helpers for harness scenarios.
 * Every helper fails by throwing; none returns a boolean.
 */

export function assertEqual(
  actual: unknown,
  expected: unknown,
  message?: string,
): void {
  if (!Object.is(actual, expected)) {
    throw new Error(
      message ??
        `assertEqual failed: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`,
    );
  }
}

export function assertNotEqual(
  actual: unknown,
  expected: unknown,
  message?: string,
): void {
  if (Object.is(actual, expected)) {
    throw new Error(
      message ??
        `assertNotEqual failed: both sides are ${JSON.stringify(actual)}`,
    );
  }
}

export function assertTrue(condition: boolean, message: string): void {
  if (condition !== true) {
    throw new Error(message);
  }
}

export function assertFalse(condition: boolean, message: string): void {
  if (condition !== false) {
    throw new Error(message);
  }
}

export function assertLessThan(
  actual: number,
  bound: number,
  message?: string,
): void {
  if (!(actual < bound)) {
    throw new Error(
      message ?? `assertLessThan failed: ${actual} is not < ${bound}`,
    );
  }
}

export function assertGreaterThan(
  actual: number,
  bound: number,
  message?: string,
): void {
  if (!(actual > bound)) {
    throw new Error(
      message ?? `assertGreaterThan failed: ${actual} is not > ${bound}`,
    );
  }
}

export function assertGreaterThanOrEqual(
  actual: number,
  bound: number,
  message?: string,
): void {
  if (!(actual >= bound)) {
    throw new Error(
      message ??
        `assertGreaterThanOrEqual failed: ${actual} is not >= ${bound}`,
    );
  }
}

export function assertIncludes(
  haystack: string | readonly unknown[],
  needle: unknown,
  message?: string,
): void {
  const found =
    typeof haystack === "string"
      ? haystack.includes(String(needle))
      : haystack.includes(needle);
  if (!found) {
    throw new Error(
      message ??
        `assertIncludes failed: ${JSON.stringify(needle)} not in ${JSON.stringify(haystack)}`,
    );
  }
}

export function assertNotIncludes(
  haystack: string,
  needle: string,
  message?: string,
): void {
  if (haystack.includes(needle)) {
    throw new Error(
      message ?? `assertNotIncludes failed: found ${JSON.stringify(needle)}`,
    );
  }
}

export function assertEmpty(
  items: readonly unknown[],
  message?: string,
): void {
  if (items.length !== 0) {
    throw new Error(
      message ?? `assertEmpty failed: ${JSON.stringify(items)}`,
    );
  }
}

export function assertDefined<T>(
  value: T | undefined | null,
  message: string,
): asserts value is T {
  if (value === undefined || value === null) {
    throw new Error(message);
  }
}

export function assertTypeof(
  value: unknown,
  expected: "string" | "number" | "boolean",
  message?: string,
): void {
  if (typeof value !== expected) {
    throw new Error(
      message ?? `assertTypeof failed: typeof ${typeof value} !== ${expected}`,
    );
  }
}

export function assertOneOf(
  value: unknown,
  allowed: readonly unknown[],
  message?: string,
): void {
  if (!allowed.includes(value)) {
    throw new Error(
      message ??
        `assertOneOf failed: ${JSON.stringify(value)} not in ${JSON.stringify(allowed)}`,
    );
  }
}

export function assertEndsWith(
  value: string,
  suffix: string,
  message?: string,
): void {
  if (!value.endsWith(suffix)) {
    throw new Error(
      message ?? `assertEndsWith failed: ${JSON.stringify(value)}`,
    );
  }
}
