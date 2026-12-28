/** Intentionally illegal: createRequire aliased. */
import { createRequire as cr } from "node:module";

export const bad = cr(import.meta.url);
