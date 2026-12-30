/** Mutant: .mjs under src must be scanned. */
export async function read() {
  return (await import("node:process")).env;
}
