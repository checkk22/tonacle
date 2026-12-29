/**
 * Intentionally illegal bypasses for the closed harness/scenarios surface.
 * Ignored by default `eslint .`; unit tests lint it with `--no-ignore` and
 * compare `eslint -f json` to the exact expected diagnostics.
 */
import { expect } from "vitest";
import { findCanaryLeaks } from "../lib/canary.js";
import { withWorkspace } from "../lib/scenario.js";

export function bypassAliasComputed(f: () => void): void {
  const t = "toThrow";
  const aliasMatcher = (expect(f) as unknown as Record<string, () => void>)[t];
  if (aliasMatcher) aliasMatcher();
}

export function bypassReflectGet(f: () => void): void {
  const matcher = Reflect.get(expect(f), "toThrow") as () => void;
  matcher();
}

export function bypassQuotedToThrowKey(): { toThrow: number } {
  const c = 1;
  return { "toThrow": c };
}

export function bypassConcatKey(f: () => void): void {
  const concatMatcher = (expect(f) as unknown as Record<string, () => void>)["to" + "Throw"];
  if (concatMatcher) concatMatcher();
}

export async function bypassTemplateRejects(): Promise<void> {
  await expect(Promise.reject(new Error("x")))[`rejects`];
}

export function bypassCatch(): void {
  Promise.resolve().catch(() => undefined);
}

export function bypassThenRejected(): void {
  Promise.resolve().then(undefined, () => undefined);
}

export function bypassWeakHelper(): unknown {
  return findCanaryLeaks({ chunks: [] });
}

export function bypassVoidLifecycle(): void {
  void withWorkspace(async () => undefined);
}
