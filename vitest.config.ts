import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // `?raw` reads in template tests need Vite to process CSS instead of
    // replacing the import with an empty string.
    css: true,
    include: [
      "template/src/**/*.test.ts",
      "template/src/**/*.test.tsx",
      "tests/unit/**/*.test.ts",
      "tests/integration/**/*.test.ts"
    ],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "template/src/**/*.browser.test.ts",
      "template/src/**/*.browser.test.tsx"
    ]
  }
});
