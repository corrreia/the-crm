import { defineConfig } from "vitest/config";

/** The Node project: the pure modules (URLs, the API client). */
export default defineConfig({
  test: {
    include: ["__tests__/*.test.ts"],
    environment: "node",
  },
});
