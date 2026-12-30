/** Mutant: destructure env off process. */
export function read(): string | undefined {
  const { env } = process;
  return env["TONACLE_X"];
}
