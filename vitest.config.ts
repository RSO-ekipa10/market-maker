import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // A single worker running one file at a time keeps memory use low on a laptop.
    maxWorkers: 1,
    fileParallelism: false,
    include: ["tests/**/*.test.ts"],
    reporters: ["default", "junit"],
    outputFile: { junit: "reports/junit.xml" },
    coverage: {
      provider: "v8",
      reportsDirectory: "coverage",
      reporter: ["text", "lcov", "json-summary"],
      include: ["src/**/*.ts"],
      // Wiring only (main.ts) and types only (ports.ts, use-cases.ts): nothing to cover.
      exclude: ["src/main.ts", "src/usecases/ports.ts", "src/usecases/use-cases.ts"],
      thresholds: { statements: 80, functions: 80, lines: 80 },
    },
  },
});
