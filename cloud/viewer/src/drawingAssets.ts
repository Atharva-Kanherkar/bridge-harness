// The viewer's stand-in for the app's drawingAssets.ts: Excalidraw's fonts are
// served with the viewer's other files under /assets/, which bridge-viewer
// serves (vite.config.ts copies them there, under the package's version).

declare global {
  interface Window { EXCALIDRAW_ASSET_PATH?: string | string[] }
}
declare const BRIDGE_EXCALIDRAW_ASSET_PATH: string;

export const excalidrawAssetPath = BRIDGE_EXCALIDRAW_ASSET_PATH;
window.EXCALIDRAW_ASSET_PATH = excalidrawAssetPath;
