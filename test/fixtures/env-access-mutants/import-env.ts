/** Mutant: import env from node:process. */
import { env } from "node:process";

export function read(): string | undefined {
  return env["TONACLE_X"];
}
