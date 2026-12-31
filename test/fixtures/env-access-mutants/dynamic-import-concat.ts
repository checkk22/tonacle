/** Mutant: await import("node:" + "process"). */
export async function read(): Promise<unknown> {
  return (await import("node:" + "process")).env;
}
