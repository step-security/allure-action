import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/spec/**/*.{test,spec}.{ts,tsx,js,mjs,mts}"],
  },
});
