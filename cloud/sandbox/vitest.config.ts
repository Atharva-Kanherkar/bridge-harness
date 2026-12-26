import { defineConfig } from "vitest/config";

// The sandbox Worker is a pure fetch handler with no bindings, so its tests run in Node.
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
