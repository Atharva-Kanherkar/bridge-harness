import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SHORTCUTS } from "./keymap";
import { ZOOM_STEPS } from "./zoom";

const tauriConfig = JSON.parse(readFileSync(join(__dirname, "..", "src-tauri", "tauri.conf.json"), "utf8"));
const capability = JSON.parse(readFileSync(join(__dirname, "..", "src-tauri", "capabilities", "default.json"), "utf8"));
const menuSource = readFileSync(join(__dirname, "..", "src-tauri", "src", "menu.rs"), "utf8");

describe("desktop text zoom", () => {
  it("keeps Tauri's injected zoom polyfill switched off", () => {
    expect(tauriConfig.app.windows[0].zoomHotkeysEnabled).toBe(false);
  });

  it("still grants the webview command Bridge now applies the level with", () => {
    expect(capability.permissions).toContain("core:webview:allow-set-webview-zoom");
  });

  it("answers zoom from the command table, at a finer step than 20%", () => {
    const ids = ["zoom-in", "zoom-out", "zoom-reset"];
    for (const id of ids) {
      expect(SHORTCUTS.some(shortcut => shortcut.id === id), `${id} is a command`).toBe(true);
    }
    const above = ZOOM_STEPS.filter(step => step > 1);
    expect(above[0]).toBeLessThan(1.2);
  });

  it("carries all three zoom commands in the View menu", () => {
    for (const id of ["zoom-in", "zoom-out", "zoom-reset"]) {
      expect(menuSource, `${id} is a menu item`).toContain(`Command("${id}"`);
    }
  });
});
