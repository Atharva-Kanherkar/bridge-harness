import fs from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import type { OutputBundle, OutputChunk } from "rollup";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

// The web viewer (docs/artifacts.md, A4): built with the desktop app's
// toolchain so it renders pages with the app's own Markdown renderer, tokens
// and UI kit. Run from the repository root: `bun run viewer:build`.
const root = path.resolve(__dirname, "../..");

// Excalidraw's fonts ship with the viewer under /assets/excalidraw-<version>/, the
// path bridge-viewer serves; never from a CDN, which the CSP refuses.
const excalidrawFonts = path.join(root, "node_modules/@excalidraw/excalidraw/dist/prod/fonts");
const SKIPPED_FONTS = new Set(["Xiaolai"]);
// Font file names carry no hash, so the package version goes in the path: an
// upgrade gets new URLs, and `immutable` stays true.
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

/** Packages a page loads only when its `features[]` names them. */
export const LAZY_PACKAGES = ["@excalidraw/excalidraw", "mermaid", "katex"];

/** The modules a page loads before any feature asks for more: the entry and its static imports. */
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

/** Fail the build if a plain Markdown page would download a renderer it does not use. */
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
      // The app's drawingAssets.ts points Excalidraw at /excalidraw/; the viewer's files live under /assets/.
      { find: /^\.\/drawingAssets$/, replacement: path.join(__dirname, "src/drawingAssets.ts") },
    ],
  },
  build: {
    outDir: path.join(__dirname, "dist"),
    emptyOutDir: true,
    target: "es2022",
    // CSP has no 'unsafe-inline' for scripts: keep every module a file.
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
