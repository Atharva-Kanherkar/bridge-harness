declare global {
  interface Window { EXCALIDRAW_ASSET_PATH?: string | string[] }
}
declare const BRIDGE_EXCALIDRAW_ASSET_PATH: string;

export const excalidrawAssetPath = BRIDGE_EXCALIDRAW_ASSET_PATH;
window.EXCALIDRAW_ASSET_PATH = excalidrawAssetPath;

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
