/** Mutant: alias process then read env. */
export function read(): string | undefined {
  const p = process;
  return p.env["TONACLE_X"];
}
