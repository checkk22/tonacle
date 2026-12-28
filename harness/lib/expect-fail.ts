/**
 * Re-throw after logging so `npm run verify` prints why each test.fails scenario
 * is still red. Vitest itself only shows a green check for expected failures.
 */
export async function withExpectedFailureLog(
  label: string,
  fn: () => Promise<void>,
): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const short = msg.replace(/\s+/g, " ").trim().slice(0, 300);
    console.info(`[échec attendu] ${label}: ${short}`);
    throw err;
  }
}
