import fs from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import type { OutputBundle, OutputChunk } from "rollup";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

const root = path.resolve(__dirname, "../..");

const excalidrawFonts = path.join(root, "node_modules/@excalidraw/excalidraw/dist/prod/fonts");
const SKIPPED_FONTS = new Set(["Xiaolai"]);
const excalidrawVersion = (JSON.parse(fs.readFileSync(path.join(root, "node_modules/@excalidraw/excalidraw/package.json"), "utf8")) as { version: string }).version;
export const EXCALIDRAW_ASSET_DIR = `assets/excalidraw-${excalidrawVersion}/`;

function excalidrawFontsPlugin(): Plugin {
  return {
    name: "bridge-viewer-excalidraw-fonts",
    generateBundle() {
      if (!fs.existsSync(excalidrawFonts)) return;
      for (const family of fs.readdirSync(excalidrawFonts)) {
        if (SKIPPED_FONTS.has(family)) continue;
        for (const file of fs.readdirSync(path.join(excalidrawFonts, family))) {
          this.emitFile({ type: "asset", fileName: `${EXCALIDRAW_ASSET_DIR}fonts/${family}/${file}`, source: fs.readFileSync(path.join(excalidrawFonts, family, file)) });
        }
      }
    },
  };
}

export const LAZY_PACKAGES = ["@excalidraw/excalidraw", "mermaid", "katex"];

export function startupModules(bundle: OutputBundle): string[] {
  const chunks = Object.values(bundle).filter((item): item is OutputChunk => item.type === "chunk");
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const seen = new Set<string>();
  const queue = chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName);
  while (queue.length > 0) {
    const name = queue.pop() as string;
    if (seen.has(name)) continue;
    seen.add(name);
    for (const next of byName.get(name)?.imports ?? []) queue.push(next);
  }
  return [...seen].flatMap((name) => Object.keys(byName.get(name)?.modules ?? {}));
}

function lazyRenderersPlugin(): Plugin {
  return {
    name: "bridge-viewer-lazy-renderers",
    apply: "build",
    generateBundle(_options, bundle) {
      const leaked = startupModules(bundle).filter((id) => LAZY_PACKAGES.some((name) => id.includes(`/node_modules/${name}/`)));
      if (leaked.length > 0) this.error(`The viewer's startup chunks include lazy renderers: ${leaked.slice(0, 5).join(", ")}`);
    },
  };
}

export default defineConfig({
  root: __dirname,
  plugins: [react(), tailwindcss(), excalidrawFontsPlugin(), lazyRenderersPlugin()],
  define: { BRIDGE_EXCALIDRAW_ASSET_PATH: JSON.stringify(`/${EXCALIDRAW_ASSET_DIR}`) },
  resolve: {
    alias: [
      { find: "@", replacement: path.join(root, "src") },
      { find: /^\.\/drawingAssets$/, replacement: path.join(__dirname, "src/drawingAssets.ts") },
    ],
  },
  build: {
    outDir: path.join(__dirname, "dist"),
    emptyOutDir: true,
    target: "es2022",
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
