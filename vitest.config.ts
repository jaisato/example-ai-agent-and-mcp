import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.ts"],
      // Entrypoints are exercised by the demo smoke test, not unit tests.
      exclude: ["src/**/*.test.ts", "src/agent/index.ts", "src/mcp-server/index.ts"],
    },
  },
});
