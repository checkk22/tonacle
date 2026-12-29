/**
 * Closed assertion helpers for harness scenarios.
 * Every helper fails by throwing and returns nothing. An optional label is
 * appended to the fixed failure text, so it cannot replace it.
 */

function fail(reason: string, label?: string): never {
  throw new Error(label === undefined ? reason : `${reason} (${label})`);
}

export function assertEqual(actual: unknown, expected: unknown, label?: string): void {
  if (!Object.is(actual, expected)) {
    fail(
      `assertEqual failed: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`,
      label,
    );
  }
}

export function assertNotEqual(actual: unknown, unexpected: unknown, label?: string): void {
  if (Object.is(actual, unexpected)) {
    fail(`assertNotEqual failed: both sides are ${JSON.stringify(actual)}`, label);
  }
}

export function assertLessThan(actual: number, bound: number, label?: string): void {
  if (!(actual < bound)) {
    fail(`assertLessThan failed: ${actual} is not < ${bound}`, label);
  }
}

export function assertAtLeast(actual: number, bound: number, label?: string): void {
  if (!(actual >= bound)) {
    fail(`assertAtLeast failed: ${actual} is not >= ${bound}`, label);
  }
}

export function assertIncludes(
  haystack: readonly unknown[],
  needle: unknown,
  label?: string,
): void {
  if (!haystack.includes(needle)) {
    fail(
      `assertIncludes failed: ${JSON.stringify(needle)} not in ${JSON.stringify(haystack)}`,
      label,
    );
  }
}

export function assertExcludes(haystack: string, needle: string, label?: string): void {
  if (haystack.includes(needle)) {
    fail(`assertExcludes failed: found ${JSON.stringify(needle)}`, label);
  }
}

export function assertDefined<T>(
  value: T | undefined | null,
  label: string,
): asserts value is T {
  if (value === undefined || value === null) {
    fail("assertDefined failed", label);
  }
}
