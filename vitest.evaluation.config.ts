import { defineConfig } from "vitest/config";

export default defineConfig({
    test: { include: ["evaluation/**/*.eval.ts"], testTimeout: 30_000 },
});
