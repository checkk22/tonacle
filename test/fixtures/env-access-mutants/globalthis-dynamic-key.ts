/** Mutant: globalThis[k] with non-literal key. */
const k = "process";
export function read(): unknown {
  return globalThis[k];
}
