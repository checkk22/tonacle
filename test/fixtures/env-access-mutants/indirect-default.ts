/** Mutant: reintroduce env via default-parameter alias of process.env. */
export function f(env = process.env): string | undefined {
  return env["TONACLE_X"];
}
