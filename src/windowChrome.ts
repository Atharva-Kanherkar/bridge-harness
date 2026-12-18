import { bridgeApi } from "./api";

export const FLUSH_WINDOW_EVENT = "bridge-flush-window";

export function isFlushWindowDocument(): boolean {
  return document.documentElement.hasAttribute("data-flush-window");
}

export function setLayoutFullscreenDocument(on: boolean): void {
  document.documentElement.toggleAttribute("data-fullscreen", on);
}

export function notifyLayoutFullscreen(on: boolean): void {
  bridgeApi.notifyLayoutFullscreen(on);
}
