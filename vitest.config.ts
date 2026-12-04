import { defineConfig } from "vitest/config";

// One worker, one file at a time: keeps the suite light on a laptop.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    maxWorkers: 1,
    fileParallelism: false,
    reporters: ["default", "junit"],
    outputFile: { junit: "reports/junit.xml" },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // The composition root and the interface-only file have no logic of their own to cover.
      exclude: ["src/main.ts", "src/usecases/ports.ts"],
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "coverage",
      thresholds: { lines: 80, functions: 80, statements: 80 },
    },
  },
});
