// The viewer's stand-in for the app's drawingAssets.ts: Excalidraw's fonts are
// served with the viewer's other files under /assets/, which bridge-viewer
// serves (vite.config.ts copies them there, under the package's version).

declare global {
  interface Window { EXCALIDRAW_ASSET_PATH?: string | string[] }
}
declare const BRIDGE_EXCALIDRAW_ASSET_PATH: string;

export const excalidrawAssetPath = BRIDGE_EXCALIDRAW_ASSET_PATH;
window.EXCALIDRAW_ASSET_PATH = excalidrawAssetPath;

// Excalidraw appends an esm.sh copy of every font as a fallback source. The
// viewer's CSP allows fonts only from itself, and Chrome checks each source
// when the face is built, so each of the ~230 faces logged a CSP error. Drop
// the fallback: the viewer always serves the fonts, and a reader's browser
// should not be pointed at a third party anyway.
const FALLBACK_SOURCE = /,\s*url\(https:\/\/esm\.sh\/[^)]*\)\s*(?:format\([^)]*\))?/g;
export function withoutCdnFallback(source: string): string {
  return source.replace(FALLBACK_SOURCE, "");
}
const NativeFontFace = window.FontFace;
window.FontFace = class extends NativeFontFace {
  constructor(family: string, source: string | BufferSource, descriptors?: FontFaceDescriptors) {
    super(family, typeof source === "string" ? withoutCdnFallback(source) : source, descriptors);
  }
};
