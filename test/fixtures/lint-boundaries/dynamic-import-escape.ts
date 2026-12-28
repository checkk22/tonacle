/** Intentionally illegal: dynamic import escape. */
export async function bad() {
  return import("better-sqlite3-multiple-ciphers");
}
