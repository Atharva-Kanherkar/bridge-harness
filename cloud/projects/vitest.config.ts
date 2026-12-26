import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const root = import.meta.dirname;

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: path.join(root, "wrangler.jsonc") },
      miniflare: {
        bindings: {
          WORKOS_CLIENT_IDS: "client_projects_test",
          PUBLIC_ORIGIN: "https://projects.test",
          ALLOWED_PEOPLE: "user_owner, user_other",
          OPERATORS: "user_owner",
          SPRITES_TOKEN: "sprites-not-a-real-token",
          KEY_SECRET: btoa("0123456789abcdef0123456789abcdef"),
        },
      },
    }),
  ],
  test: { root, include: ["test/**/*.test.ts"], testTimeout: 20_000 },
});
