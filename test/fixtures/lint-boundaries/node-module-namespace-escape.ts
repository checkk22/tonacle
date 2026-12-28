/** Intentionally illegal: namespace import of node:module. */
import * as mod from "node:module";

export const bad = mod.createRequire(import.meta.url);
