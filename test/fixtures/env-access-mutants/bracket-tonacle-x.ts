/** Mutant: reintroduce a bracket env read outside the whitelist. */
export function read(): string | undefined {
  return process.env["TONACLE_X"];
}
