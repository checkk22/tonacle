/**
 * Intentionally illegal code for the closed harness/scenarios surface.
 * Ignored by default `eslint .`; unit tests lint it with `--no-ignore` and
 * compare `eslint -f json` to the exact expected diagnostics.
 * Each case avoids relying on another case's violation where possible.
 */
import { expect } from "vitest";
import { dbPath } from "../lib/disk.js";
import { findCanaryLeaks as weakHelper } from "../lib/canary.js";
import { withWorkspace } from "../lib/scenario.js";

type Bag = { [key: string]: () => void; toThrow: () => void; rejects: () => void };

export const directVitest = expect;
export const internalLib = dbPath;
export const importedWeakHelper = () => weakHelper({ chunks: [] });

export function aliasComputed(f: Bag): unknown {
  const t = "toThrow";
  return f[t];
}
export const reflectGet = (f: Bag): unknown => Reflect.get(f, "toThrow");
export function quotedDestructure(f: Bag): unknown {
  const { "toThrow": c } = f;
  return c;
}
export const concatKey = (f: Bag): unknown => f["to" + "Throw"];
export const templateKey = (f: Bag): unknown => f[`rejects`];
export const swallowCatch = (p: Promise<void>) => p.catch(() => undefined);
export const swallowThen = (p: Promise<void>) => p.then(undefined, () => undefined);
export function floatingVoid(): void {
  void withWorkspace(async () => undefined);
}

export const misused = (xs: number[]) => xs.forEach(async () => undefined);
export function tryCatch(): unknown {
  try {
    return JSON.parse("{");
  } catch {
    return null;
  }
}
export const dynamicImport = () => import("vitest");
export const cjsRequire = () => require("vitest");
export const gGlobalThis = globalThis;
export const gProcess = process;
export const gEval = eval;
export const gFunction = Function;
export const gDescriptor = Object.getOwnPropertyDescriptor;
export const gPromise = Promise;
export const numericIndex = (xs: number[]) => xs[0];
