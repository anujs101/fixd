import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/acceptance/**"],
    // Many tests run real compilers, package scripts and replay workers. A busy machine can take several times longer.
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: ["cli/lib/**", "src/actions/**"],
    },
  },
});
