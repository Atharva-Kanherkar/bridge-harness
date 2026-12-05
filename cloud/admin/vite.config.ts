import path from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vitest/config";

// The admin console: built with the desktop app's toolchain so it imports the
// desktop's tokens (src/index.css) and UI kit (src/components/ui) instead of
// copying them. Run from the repository root: `bun run admin:build`.
const root = path.resolve(__dirname, "../..");

export default defineConfig({
  root: __dirname,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.join(root, "src"),
    },
  },
  build: {
    outDir: path.join(__dirname, "dist"),
    emptyOutDir: true,
    target: "es2022",
    // CSP has no 'unsafe-inline': keep every module and stylesheet a file.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
  test: {
    root: __dirname,
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: [path.join(root, "src/testSetup.ts")],
  },
});
