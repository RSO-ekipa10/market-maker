import { defineConfig } from "vitest/config";

// The tests that need a real NATS server. Testcontainers starts it, so a Docker daemon has to be running.
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 60_000,
    // The first start of a container may include pulling its image.
    hookTimeout: 240_000,
  },
});
