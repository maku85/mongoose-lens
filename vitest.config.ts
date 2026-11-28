import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // mongodb-memory-server downloads binaries on first run.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // One file at a time: each integration file starts its own MongoDB.
    fileParallelism: false,
  },
});
