/** Mutant: reach the environment via process["env"]. */
export function read(): NodeJS.ProcessEnv {
  return process["env"];
}
