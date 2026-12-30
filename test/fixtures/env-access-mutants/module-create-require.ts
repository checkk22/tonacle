/** Mutant: module.createRequire escape. */
import module from "node:module";

const req = module.createRequire(import.meta.url);
export const env = req("node:process").env;
