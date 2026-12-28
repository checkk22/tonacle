/** Intentionally illegal: harness scenarios must not use toThrow. */
import { expect } from "vitest";

export function bannedDenialCheck(call: { ok: boolean; result: unknown }): void {
  if (call.ok) {
    expect(() => JSON.parse(String(call.result))).toThrow();
  }
}

export async function bannedRejects(): Promise<void> {
  await expect(Promise.reject(new Error("INTERNAL"))).rejects.toThrow();
}
