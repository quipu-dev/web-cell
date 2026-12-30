import { defineConfig } from "vitest/config";

// Browser scenarios: they need a built `dist/site`, Chrome and a few seconds
// each, so they are not part of `pnpm test`.
export default defineConfig({
  test: {
    include: ["tests/e2e/**/*.e2e.ts"],
    environment: "node",
    testTimeout: 180_000,
    hookTimeout: 180_000,
    fileParallelism: false
  }
});
