/** Mutant: reach process.env via globalThis.process. */
export function read(): string | undefined {
  return globalThis.process.env["TONACLE_X"];
}
