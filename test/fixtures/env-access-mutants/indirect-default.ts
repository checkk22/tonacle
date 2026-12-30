/** Mutant: reintroduce TONACLE_IN_CONTAINER via aliased process.env default. */
export function detect(env = process.env): string | undefined {
  return env["TONACLE_IN_CONTAINER"];
}
