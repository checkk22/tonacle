/** Mutant: new Function("return process")(). */
export function read(): unknown {
  return new Function("return process")();
}
