/** Intentionally illegal: createRequire escape. */
import { createRequire } from "node:module";

const req = createRequire(import.meta.url);
export const bad = req("better-sqlite3-multiple-ciphers");
