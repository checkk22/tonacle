/** Mutant: createRequire + require("process"). */
import { createRequire } from "node:module";

const req = createRequire(import.meta.url);
export const env = req("process").env;
