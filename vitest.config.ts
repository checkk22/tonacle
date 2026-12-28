import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["harness/scenarios/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: "forks",
    fileParallelism: false,
    reporters: ["verbose"],
  },
});
