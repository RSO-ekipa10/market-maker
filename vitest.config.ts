import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // A single worker running one file at a time keeps memory use low on a laptop.
    maxWorkers: 1,
    fileParallelism: false,
    include: ["tests/**/*.test.ts"],
    // They need a Docker daemon; see vitest.integration.config.ts.
    exclude: ["tests/integration/**", "node_modules/**"],
    reporters: ["default", "junit"],
    outputFile: { junit: "reports/junit.xml" },
    coverage: {
      provider: "v8",
      reportsDirectory: "coverage",
      reporter: ["text", "lcov", "json-summary"],
      include: ["src/**/*.ts"],
      // Wiring only (main.ts), types only (ports.ts, use-cases.ts) and the consumer loop, which needs a NATS server and is
      // covered by the integration tests; the rules it applies to a message are in message-handlers.ts.
      exclude: ["src/main.ts", "src/usecases/ports.ts", "src/usecases/use-cases.ts", "src/adapters/nats/jetstream-consumer.ts"],
      thresholds: { statements: 80, functions: 80, lines: 80 },
    },
  },
});
