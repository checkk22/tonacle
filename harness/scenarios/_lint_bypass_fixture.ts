/**
 * Intentionally illegal bypasses for harness/scenarios denial guards.
 * Ignored by default `eslint .`; unit tests lint it with `--no-ignore` so it
 * receives the exact scenarios ESLint config (D2).
 */
import { expect } from "vitest";

export function bannedToThrowError(call: { ok: boolean; result: unknown }): void {
  if (call.ok) {
    expect(() => JSON.parse(String(call.result))).toThrowError();
  }
}

export async function bannedRejectsToThrowError(): Promise<void> {
  await expect(Promise.reject(new Error("INTERNAL"))).rejects.toThrowError();
}

export function bannedComputedToThrow(call: { result: unknown }): void {
  expect(() => JSON.parse(String(call.result)))["toThrow"]();
}

export function bannedDestructuredToThrow(call: { result: unknown }): void {
  const { toThrow } = expect(() => JSON.parse(String(call.result)));
  toThrow();
}

export function bannedTryCatchOracle(): void {
  expect.assertions(1);
  try {
    throw new Error("INTERNAL");
  } catch (err) {
    expect(err).toBeDefined();
  }
}

export async function bannedRejectsToBeDefined(): Promise<void> {
  await expect(Promise.reject(new Error("x"))).rejects.toBeDefined();
}
