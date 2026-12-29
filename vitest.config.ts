import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["template/src/**/*.test.ts", "template/src/**/*.test.tsx"]
  }
});
