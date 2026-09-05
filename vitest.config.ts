import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      // Floors, not targets: `npm run test:coverage` (and CI) fail when a
      // change drops below them. The entrypoints count too - their bootstrap
      // is exported and tested; only the run-directly guards stay uncovered.
      thresholds: { lines: 85, statements: 85, branches: 75, functions: 85 },
    },
  },
});
